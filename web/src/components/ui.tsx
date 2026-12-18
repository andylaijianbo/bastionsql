import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, CheckCircle2, Copy, Loader2, X, XCircle } from "lucide-react";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "violet";

function moveBetweenTabs(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing ||
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const list = event.currentTarget.closest('[role="tablist"]');
  if (!list) return;
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('button[role="tab"]:enabled'));
  const index = tabs.indexOf(event.currentTarget);
  if (index === -1) return;
  let next = 0;
  if (event.key === "End") next = tabs.length - 1;
  if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
  if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}

/**
 * accent: accent pill with an inset ring (primary tab bars).
 * accentFlat: the same accent fill without the ring or hover fill.
 * segmented: raised surface on an inset track (header toggles).
 */
export type TabVariant = "accent" | "accentFlat" | "segmented";
/** md: standard; sm: compact; smWide: compact height with md's horizontal padding. */
export type TabSize = "md" | "sm" | "smWide";

const tabVariantStyle: Record<TabVariant, { layout: string; active: string; idle: string }> = {
  accent: {
    layout: "inline-flex items-center gap-1.5 rounded-lg",
    active: "bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]",
    idle: "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  },
  accentFlat: {
    layout: "rounded-lg",
    active: "bg-[var(--accent-soft)] text-[var(--accent-fg)]",
    idle: "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
  },
  segmented: {
    layout: "rounded-md",
    active: "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs",
    idle: "text-[var(--text-muted)] hover:text-[var(--text-primary)]",
  },
};

const tabSizeStyle: Record<TabSize, string> = {
  md: "px-3 py-1.5",
  sm: "px-2.5 py-1",
  smWide: "px-3 py-1",
};

/** `className` adds layout classes for one tab bar; looks and padding come from `variant` and `size`. */
export function TabButton({
  selected,
  onClick,
  variant = "accent",
  size = "md",
  className = "",
  children,
}: {
  selected: boolean;
  onClick: () => void;
  variant?: TabVariant;
  size?: TabSize;
  className?: string;
  children: ReactNode;
}) {
  const look = tabVariantStyle[variant];
  const classes = [look.layout, tabSizeStyle[size], "text-xs font-medium transition", selected ? look.active : look.idle, className]
    .filter(Boolean)
    .join(" ");
  return <button type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
    onKeyDown={moveBetweenTabs} onClick={onClick} className={classes}>{children}</button>;
}

const badgeToneStyle: Record<BadgeTone, string> = {
  neutral:
    "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]",
  accent:
    "bg-[var(--accent-soft)] text-[var(--accent-fg)] border-[var(--accent-border)]",
  success:
    "bg-[var(--success-soft)] text-[var(--success-fg)] border-[var(--success-border)]",
  warning:
    "bg-[var(--warning-soft)] text-[var(--warning-fg)] border-[var(--warning-border)]",
  danger:
    "bg-[var(--danger-soft)] text-[var(--danger-fg)] border-[var(--danger-border)]",
  violet:
    "bg-[var(--violet-soft)] text-[var(--violet-fg)] border-[var(--violet-border)]",
};

export function Badge({
  children,
  tone = "neutral",
  className = "",
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs font-medium leading-tight ${badgeToneStyle[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function MethodBadge({ method }: { method: string }) {
  const upper = (method || "GET").toUpperCase();
  const tone: BadgeTone =
    upper === "GET"
      ? "accent"
      : upper === "POST"
      ? "success"
      : upper === "PUT" || upper === "PATCH"
      ? "warning"
      : upper === "DELETE"
      ? "danger"
      : "neutral";
  return <Badge tone={tone}>{upper}</Badge>;
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-[var(--text-secondary)]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2.5">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  subtitle,
  action,
  children,
  className = "",
  noPad = false,
}: {
  title?: ReactNode;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  noPad?: boolean;
}) {
  return (
    <section
      className={`shadow-[var(--shadow-card)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${className}`}
    >
      {(title || action) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-[var(--text-primary)]">{title}</h2>}
            {subtitle && <div className="mt-0.5 text-xs text-[var(--text-muted)]">{subtitle}</div>}
          </div>
          {action && <div className="flex items-center gap-2">{action}</div>}
        </div>
      )}
      <div className={noPad ? "" : "p-4"}>{children}</div>
    </section>
  );
}

export function CopyButton({
  value,
  label,
  copiedLabel,
}: {
  value: string;
  /** Overrides the default common.copy label. */
  label?: string;
  /** Overrides the default common.copied label. */
  copiedLabel?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted browsers.
    }
  };

  const shown = copied ? copiedLabel ?? t("common.copied") : label ?? t("common.copy");

  return (
    <button
      type="button"
      onClick={() => void onCopy()}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
    >
      {copied ? <Check className="h-3 w-3 text-[var(--success-fg)]" /> : <Copy className="h-3 w-3" />}
      <span aria-live="polite">{shown}</span>
    </button>
  );
}

/** Outcome message a view shows after an action; rendered by NoticeBanner. */
export type Notice = { kind: "ok" | "err"; text: string };

export function NoticeBanner({
  kind,
  text,
}: {
  kind: Notice["kind"] | "warn";
  text: string;
}) {
  const styles =
    kind === "ok"
      ? "border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success-fg)]"
      : kind === "warn"
      ? "border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning-fg)]"
      : "border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-fg)]";
  const Icon = kind === "ok" ? CheckCircle2 : kind === "warn" ? AlertTriangle : XCircle;
  return (
    <div
      role={kind === "err" ? "alert" : "status"}
      className={`bsql-drop-in flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium ${styles}`}
    >
      <Icon className="h-4 w-4 shrink-0" />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-inset)] px-6 py-10 text-center">
      <div
        aria-hidden="true"
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]"
      >
        {icon}
      </div>
      <div className="text-sm font-medium text-[var(--text-primary)]">{title}</div>
      {description && <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">{description}</p>}
    </div>
  );
}

export const fieldLabelCls =
  "mb-1 block text-xs font-medium text-[var(--text-secondary)]";

export const inputCls =
  "w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition focus:border-[var(--accent)] focus:outline-none";

export const selectCls =
  "rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent)] focus:outline-none";

export const btnSecondaryCls =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50";

export const btnPrimaryCls =
  "inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:opacity-50";

export const btnDangerCls =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5 text-xs font-medium text-[var(--danger-fg)] transition hover:opacity-90 disabled:opacity-50";

export const btnSuccessCls =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--success-border)] bg-[var(--success-soft)] px-3 py-1.5 text-xs font-medium text-[var(--success-fg)] transition hover:opacity-90 disabled:opacity-50";

export const btnDangerSmCls =
  "inline-flex items-center justify-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-xs font-medium text-[var(--danger-fg)] transition hover:opacity-90 disabled:opacity-50";

const buttonVariantCls = {
  primary: btnPrimaryCls,
  secondary: btnSecondaryCls,
  danger: btnDangerCls,
  success: btnSuccessCls,
} as const;

/**
 * A button that shows it is working. When onClick returns a promise the
 * button disables itself and shows a spinner until it settles, so every
 * action gets feedback the moment it is clicked. `pending` forces the state
 * for actions driven elsewhere (e.g. a mutation's isPending).
 */
export function ActionButton({
  variant = "secondary",
  pending,
  onClick,
  disabled,
  className = "",
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & {
  variant?: keyof typeof buttonVariantCls;
  pending?: boolean;
  onClick?: () => unknown;
}) {
  const [running, setRunning] = useState(false);
  const busy = pending || running;
  const handle = () => {
    const result = onClick?.();
    if (result instanceof Promise) {
      setRunning(true);
      void result.finally(() => setRunning(false));
    }
  };
  return (
    <button
      type="button"
      {...rest}
      onClick={handle}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`${buttonVariantCls[variant]} ${className}`}
    >
      {busy && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
      {children}
    </button>
  );
}

/** Matches the .bsql-sheet transition in index.css. */
const SHEET_EXIT_MS = 220;

function useDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    el.addEventListener("cancel", cancel);
    return () => el.removeEventListener("cancel", cancel);
  }, [onClose]);
  return ref;
}

/**
 * Side sheet for secondary work such as create and edit forms. It slides in
 * from the right edge and leaves the same way; Esc or the backdrop closes it.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const ref = useDialog(open, onClose);
  // Keep the content mounted until the slide-out finishes, so the sheet
  // leaves with what it showed instead of as an empty panel; fresh form
  // state still starts on every open.
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = window.setTimeout(() => setMounted(false), SHEET_EXIT_MS);
    return () => window.clearTimeout(id);
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="bsql-sheet"
      aria-label={title}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="flex h-full flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{mounted && children}</div>
        {footer && (
          <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">{footer}</div>
        )}
      </div>
    </dialog>
  );
}

/**
 * Asks before an action that deserves a second look. It grows from the
 * centre; the confirm button reports progress like ActionButton.
 */
export function ConfirmDialog({
  open,
  onClose,
  title,
  body,
  confirmLabel,
  variant = "primary",
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  variant?: keyof typeof buttonVariantCls;
  onConfirm: () => unknown;
}) {
  const { t } = useTranslation();
  const ref = useDialog(open, onClose);
  return (
    <dialog ref={ref} className="bsql-dialog" aria-label={title}>
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-2xl">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">{title}</h2>
        {body && <div className="mt-2 text-sm text-[var(--text-secondary)]">{body}</div>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnSecondaryCls}>
            {t("common.cancel")}
          </button>
          <ActionButton
            variant={variant}
            onClick={async () => {
              await onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </ActionButton>
        </div>
      </div>
    </dialog>
  );
}
