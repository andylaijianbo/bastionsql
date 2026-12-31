package mcptransport_test

import (
	"context"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcptransport"
)

// TestToolErrorCarriesTraceIDIntoStructuredError checks that every in-band
// tool error, not only invokeBoundAPI's, reports its trace ID in
// structuredContent.error.traceId.
func TestToolErrorCarriesTraceIDIntoStructuredError(t *testing.T) {
	be := berr.New(berr.CodeForbidden, "API \"x\" is not authorized or does not exist")
	be.TraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	res := mcptransport.CallToolResult(mcptransport.ToolError(context.Background(), be, true))
	if !res.IsError {
		t.Fatal("tool error result must set isError")
	}
	sc, _ := res.StructuredContent.(map[string]any)
	errObj, _ := sc["error"].(map[string]any)
	if got, _ := errObj["traceId"].(string); got != be.TraceID {
		t.Fatalf("structuredContent.error.traceId = %q, want %q (structuredContent %v)", got, be.TraceID, res.StructuredContent)
	}
	if errObj["code"] != berr.CodeForbidden {
		t.Fatalf("structuredContent.error.code = %v", errObj["code"])
	}
}
