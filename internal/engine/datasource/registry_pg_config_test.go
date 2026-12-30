package datasource

import (
	"context"
	"strings"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestInvalidPostgreSQLConfigurationHintsWithoutLeakingConnectionString(t *testing.T) {
	reg := NewRegistry(nil, NewNetGuard([]string{"db.example.com"}, false))
	const secret = "sup3r-secret-password"
	conn := store.DatasourceConnection{ConnectionString: "postgres://app:" + secret + "@db.example.com:5432/orders?sslmode=bogus"}

	_, err := reg.getNetworkSQLDB(context.Background(), "postgresql", "ds-bad-pg", conn)
	if err == nil {
		t.Fatal("expected pgxpool.ParseConfig to reject sslmode=bogus")
	}
	be, ok := berr.AsBastionError(err)
	if !ok {
		t.Fatalf("expected a BastionError, got %T: %v", err, err)
	}
	if be.Code != berr.CodeValidationFailed || be.HTTPStatus != 400 {
		t.Fatalf("code/status = %s/%d, want %s/400", be.Code, be.HTTPStatus, berr.CodeValidationFailed)
	}
	for _, leaked := range []string{secret, "db.example.com", "orders", "bogus", "failed to parse", "sslmode is invalid"} {
		if strings.Contains(be.Message, leaked) {
			t.Fatalf("message leaked %q from the connection string or driver: %q", leaked, be.Message)
		}
	}
	for _, hint := range []string{"postgres://", "postgres://user:password@host:5432/database?sslmode=require", "sslmode=disable|allow|prefer|require|verify-ca|verify-full"} {
		if !strings.Contains(be.Message, hint) {
			t.Fatalf("message %q is missing the expected-format hint %q", be.Message, hint)
		}
	}
	if be.Cause == nil {
		t.Fatal("expected the pgx parse error to stay attached as cause for the server log")
	}
}
