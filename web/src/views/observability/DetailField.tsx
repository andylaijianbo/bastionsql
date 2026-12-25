export function DetailField({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[var(--text-muted)]">{label}</dt>
      <dd className={`mt-0.5 break-all text-[var(--text-primary)] ${mono ? "font-mono" : ""}`}>{value}</dd>
    </div>
  );
}
