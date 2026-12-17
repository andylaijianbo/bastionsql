import { useTranslation } from "react-i18next";

export type DateStyle = "dateTime" | "date" | "short";

const dateStyles: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  dateTime: { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" },
  date: { year: "numeric", month: "2-digit", day: "2-digit" },
  short: { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" },
};

/**
 * The only place the UI turns timestamps into text, so every date follows the
 * selected language. Empty input gives "", unparsable input is shown as-is.
 */
export function formatDate(value: string | Date | null | undefined, locale: string, style: DateStyle = "dateTime"): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(locale, dateStyles[style]);
}

/** formatDate bound to the current i18n language. */
export function useFormatDate() {
  const { i18n } = useTranslation();
  return (value: string | Date | null | undefined, style?: DateStyle) => formatDate(value, i18n.language, style);
}
