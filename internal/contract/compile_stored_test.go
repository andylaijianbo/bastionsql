package contract

import (
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestCompileStored(t *testing.T) {
	def, ir, err := CompileStored("orders", []byte(`{"api":{"id":"orders","path":"/orders","sql":"SELECT 1 AS ok"}}`))
	if err != nil || ir == nil || ir.APIID != "orders" || def.API.ID != "orders" {
		t.Fatalf("CompileStored = %+v, %+v, %v", def, ir, err)
	}
	_, _, err = CompileStored("orders", []byte(`{"api":`))
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeExecutionFailed {
		t.Fatalf("corrupt definition error = %v, want %s", err, berr.CodeExecutionFailed)
	}
}
