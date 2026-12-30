package audit

import (
	"context"
	"log/slog"
	"time"
)

// Appender is the part of the store that appends to the audit chain.
type Appender interface {
	AppendAudit(ctx context.Context, ev Event) (Event, error)
}

// Record appends an event for a change that has already committed. The
// change must not be undone because its audit write failed, but the failure
// must be visible to operators, so it is logged rather than discarded.
// Changes that need the event and the business rows to commit together write
// the event inside their store transaction instead.
func Record(ctx context.Context, a Appender, ev Event) {
	// The business change has already committed: a client disconnect or
	// shutdown cancelling the request context must not silently drop the
	// audit event for that change. Keep a bounded timeout for the write itself.
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := a.AppendAudit(writeCtx, ev); err != nil {
		slog.ErrorContext(writeCtx, "Append audit event failed",
			"action", ev.Action, "resource_type", ev.ResourceType, "resource_id", ev.ResourceID, "error", err)
	}
}
