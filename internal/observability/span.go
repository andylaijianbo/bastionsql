package observability

import (
	"context"
	"sync/atomic"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
)

// OTLP span kinds used by BastionSQL. A zero SpanEvent.Kind is exported as
// SpanKindServer so events built before Kind existed keep their meaning.
const (
	SpanKindInternal = 1
	SpanKindServer   = 2
)

// AttrErrorCode is the span attribute that carries a failed operation's
// BastionError code.
const AttrErrorCode = "bastion.error.code"

const exporterKey ctxKey = "bastion_otlp_exporter"

// SpanEnd finishes a span started by StartSpan. statusCode follows the HTTP
// convention (>= 500 is exported as an error); extraAttrs are merged over the
// start attributes. Calls after the first are ignored.
type SpanEnd func(statusCode int, extraAttrs map[string]any)

func noopSpanEnd(int, map[string]any) {}

// Finish ends the span from an operation's error: nil is status 200; any
// error is status 500 with bastion.error.code set to the BastionError code,
// or "ERROR" for an unclassified error. The error message is never recorded,
// because it may carry driver or SQL detail.
func (end SpanEnd) Finish(err error, extraAttrs map[string]any) {
	if err == nil {
		end(200, extraAttrs)
		return
	}
	code := "ERROR"
	if be, ok := berr.AsBastionError(err); ok && be.Code != "" {
		code = be.Code
	}
	attrs := make(map[string]any, len(extraAttrs)+1)
	for k, v := range extraAttrs {
		attrs[k] = v
	}
	attrs[AttrErrorCode] = code
	end(500, attrs)
}

func (e *Exporter) enabled() bool {
	return e != nil && e.endpoint != "" && !e.closed.Load()
}

func withExporter(ctx context.Context, exp *Exporter) context.Context {
	if !exp.enabled() {
		return ctx
	}
	return context.WithValue(ctx, exporterKey, exp)
}

func exporterFromContext(ctx context.Context) *Exporter {
	if ctx == nil {
		return nil
	}
	exp, _ := ctx.Value(exporterKey).(*Exporter)
	return exp
}

// Tracing reports whether spans started from ctx are exported. Callers use it
// to skip building attributes when tracing is off.
func Tracing(ctx context.Context) bool { return exporterFromContext(ctx).enabled() }

// StartSpan starts an internal child of the span carried by ctx. The returned
// context carries the child, so spans started from it nest under it. Without
// an enabled exporter in ctx (OTLP unset, or a context that did not pass
// through Middleware) it returns ctx unchanged and a no-op end function.
//
// Attributes must never carry SQL text, parameter values or rows. attrs is
// copied, so callers may share or reuse the map.
func StartSpan(ctx context.Context, name string, attrs map[string]any) (context.Context, SpanEnd) {
	exp := exporterFromContext(ctx)
	if !exp.enabled() {
		return ctx, noopSpanEnd
	}
	parent := FromContext(ctx)
	child := TraceContext{TraceID: parent.TraceID, SpanID: ids.Hex(8), ParentSpanID: parent.SpanID, Flags: parent.Flags}
	if child.Flags == "" {
		child.Flags = "01"
	}
	merged := make(map[string]any, len(attrs)+2)
	for k, v := range attrs {
		merged[k] = v
	}
	start := time.Now().UTC()
	var ended atomic.Bool
	end := func(statusCode int, extraAttrs map[string]any) {
		if !ended.CompareAndSwap(false, true) {
			return
		}
		for k, v := range extraAttrs {
			merged[k] = v
		}
		exp.Emit(SpanEvent{
			TraceID: child.TraceID, SpanID: child.SpanID, ParentSpanID: child.ParentSpanID, Name: name,
			StartTime: start, Duration: time.Since(start), StatusCode: statusCode, Kind: SpanKindInternal, Attributes: merged,
		})
	}
	return context.WithValue(ctx, traceContextKey, child), end
}
