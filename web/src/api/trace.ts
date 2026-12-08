/** Generate a W3C traceparent header value for a new browser-originated trace. */
export function newTraceparent(): string {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
}

/** Read the trace id echoed by the backend, falling back to X-Bastion-Trace-Id. */
export function traceIdFromResponse(res: Response): string | undefined {
  const traceparent = res.headers.get("traceparent");
  if (traceparent) {
    const parts = traceparent.split("-");
    if (parts.length === 4 && parts[1]) return parts[1];
  }
  return res.headers.get("X-Bastion-Trace-Id") || undefined;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}
