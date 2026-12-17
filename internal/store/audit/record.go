package audit

import (
	"context"
	"log/slog"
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
	if _, err := a.AppendAudit(ctx, ev); err != nil {
		slog.ErrorContext(ctx, "Append audit event failed",
			"action", ev.Action, "resource_type", ev.ResourceType, "resource_id", ev.ResourceID, "error", err)
	}
}
