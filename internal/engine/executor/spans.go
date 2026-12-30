package executor

import (
	"context"

	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// startAnalyzeSpan opens the sql.analyze span around the AST firewall. It
// records the datasource, dialect and statement class, never the SQL text.
func startAnalyzeSpan(ctx context.Context, dsID, dialect, kind string) (context.Context, observability.SpanEnd) {
	if !observability.Tracing(ctx) {
		return ctx, func(int, map[string]any) {}
	}
	return observability.StartSpan(ctx, "sql.analyze", map[string]any{
		"bastion.datasource.id": dsID,
		"db.system":             dialect,
		"bastion.sql.kind":      kind,
	})
}
