package datasource

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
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

func TestSQLiteTestConnectionAndSchemaAfterExecuteReadOnly(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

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
	bizDB.SetMaxOpenConns(1)
	defer func() { _ = bizDB.Close() }()

	if _, err := bizDB.ExecContext(ctx, `CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT NOT NULL); INSERT INTO orders (id, status) VALUES (1, 'paid');`); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "ds-ro-lock", Name: "Locked SQLite", Dialect: "sqlite", Environment: "prod", Status: "healthy",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatal(err)
	}

	reg := NewRegistry(st, nil)
	reg.RegisterSQLiteDB("ds-ro-lock", bizDB)
	defer func() { _ = reg.Close() }()

	if res, err := reg.ExecuteReadOnly(ctx, "ds-ro-lock", "SELECT id, status FROM orders", nil, 2000, 10); err != nil || len(res.Rows) != 1 {
		t.Fatalf("ExecuteReadOnly = (%+v, %v), want 1 row", res, err)
	}
	if tc := reg.TestConnection(ctx, "ds-ro-lock"); !tc.OK {
		t.Fatalf("TestConnection after ExecuteReadOnly failed (deadlock regression): %s", tc.Error)
	}
	if schema, err := reg.IntrospectSchema(ctx, "ds-ro-lock"); err != nil || len(schema.Tables) != 1 {
		t.Fatalf("IntrospectSchema after ExecuteReadOnly failed: len=%d err=%v", len(schema.Tables), err)
	}
}
