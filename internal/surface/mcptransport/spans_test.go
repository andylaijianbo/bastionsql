package mcptransport

import (
	"context"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestToolErrorCodeReadsBothToolErrorShapes(t *testing.T) {
	err := berr.New(berr.CodeForbidden, "no")
	for _, includeTrace := range []bool{true, false} {
		if got := toolErrorCode(ToolError(context.Background(), err, includeTrace)); got != berr.CodeForbidden {
			t.Fatalf("includeTrace=%v: code = %q", includeTrace, got)
		}
	}
	if got := toolErrorCode(map[string]any{"isError": true}); got != "ERROR" {
		t.Fatalf("shapeless error code = %q", got)
	}
}

func TestStartToolSpanWithoutExporterIsNoop(t *testing.T) {
	ctx := context.Background()
	got, end := StartToolSpan(ctx, "author", "bastion_author_list_datasources")
	if got != ctx {
		t.Fatal("StartToolSpan without an exporter must return ctx unchanged")
	}
	end(nil)
	end(map[string]any{"isError": true})
}
