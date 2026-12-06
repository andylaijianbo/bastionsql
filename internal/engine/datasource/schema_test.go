package datasource

import (
	"context"
	"database/sql"
	"testing"

	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	_ "modernc.org/sqlite"
)

func TestSQLiteSchemaIntrospectionAndTestConnection(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("schema-test-master"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("schema-test-hmac"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bizDB.Close() }()
	_, err = bizDB.Exec(`
		CREATE TABLE orders (
			id INTEGER PRIMARY KEY,
			customer_id INTEGER NOT NULL,
			amount_cents INTEGER NOT NULL,
			region TEXT
		);
	`)
	if err != nil {
		t.Fatal(err)
	}

	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          "ds-sqlite",
		Name:        "Demo Business SQLite",
		Dialect:     "sqlite",
		Environment: "dev",
		Status:      "healthy",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatal(err)
	}

	reg := NewRegistry(st, nil)
	reg.RegisterSQLiteDB("ds-sqlite", bizDB)

	tc := reg.TestConnection(ctx, "ds-sqlite")
	if !tc.OK {
		t.Fatalf("expected TestConnection ok=true, got err=%s", tc.Error)
	}

	schema, err := reg.IntrospectSchema(ctx, "ds-sqlite")
	if err != nil {
		t.Fatalf("IntrospectSchema failed: %v", err)
	}
	if len(schema.Tables) != 1 || schema.Tables[0].Name != "orders" {
		t.Fatalf("unexpected tables: %+v", schema.Tables)
	}
	if len(schema.Tables[0].Columns) != 4 || !schema.Tables[0].Columns[0].PrimaryKey {
		t.Fatalf("unexpected columns: %+v", schema.Tables[0].Columns)
	}
}
