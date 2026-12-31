package datasource

import (
	"context"
	"database/sql"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

var keysetNamedParamRe = regexp.MustCompile(`:__bastion_ks_\d+`)

// pageAllSQLite walks every keyset page of baseSQL through the real SQLite
// read path (execSQLiteReadOnly, so rows carry normalizeSQLValue output) and
// the signed cursor round trip, and returns the ids in page order.
func pageAllSQLite(t *testing.T, r *Registry, conn store.DatasourceConnection, baseSQL string, cfg *contract.PaginationConfig, pageSize int) []int64 {
	t.Helper()
	key := []byte("keyset-sqlite-hmac-key-0123456789abcdef")
	var cur *guardrails.KeysetCursor
	var ids []int64
	for page := 0; page < 50; page++ {
		pageSQL, size, params, err := guardrails.ApplyKeysetPagination(baseSQL, "sqlite", cfg, cur, pageSize, nil)
		if err != nil {
			t.Fatalf("ApplyKeysetPagination page %d: %v", page+1, err)
		}
		var args []any
		driverSQL := keysetNamedParamRe.ReplaceAllStringFunc(pageSQL, func(m string) string {
			args = append(args, params[strings.TrimPrefix(m, ":")])
			return "?"
		})
		res, err := r.execSQLiteReadOnly(context.Background(), "ks", conn, driverSQL, args, size)
		if err != nil {
			t.Fatalf("page %d query %s: %v", page+1, driverSQL, err)
		}
		for _, row := range res.Rows {
			ids = append(ids, row["id"].(int64))
		}
		if !res.Truncated {
			return ids
		}
		vals, ok := guardrails.ExtractNextCursorValues(res.Rows[len(res.Rows)-1], cfg)
		if !ok {
			t.Fatalf("page %d: no cursor from %v", page+1, res.Rows[len(res.Rows)-1])
		}
		tok, err := guardrails.EncodeKeysetCursor(key, guardrails.KeysetCursor{APIID: "a", ReleaseNo: 1, DefinitionHash: "h", Values: vals})
		if err != nil {
			t.Fatal(err)
		}
		if cur, err = guardrails.DecodeKeysetCursor(key, tok, "a", 1, "h"); err != nil {
			t.Fatal(err)
		}
	}
	t.Fatal("pagination did not terminate")
	return nil
}

func newKeysetSQLite(t *testing.T, ddl string) (*Registry, store.DatasourceConnection) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ks.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(ddl); err != nil {
		t.Fatal(err)
	}
	r := NewRegistry(nil, nil)
	t.Cleanup(func() { _ = r.Close() })
	return r, store.DatasourceConnection{RawPath: path}
}

func assertIDs(t *testing.T, label string, got, want []int64) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got ids %v, want %v", label, got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s: got ids %v, want %v", label, got, want)
		}
	}
}

// SQLite stores DATETIME DEFAULT CURRENT_TIMESTAMP as text with a space
// ("2026-01-01 08:00:00"); the driver returns time.Time, which rows and the
// cursor carry as RFC 3339 ("...T08:00:00Z"). A text comparison against the
// cursor skipped rows; the instant comparison must return every row once.
func TestKeysetPaginationSQLiteDatetimeTextColumn(t *testing.T) {
	r, conn := newKeysetSQLite(t, `
		CREATE TABLE events (id INTEGER PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
		INSERT INTO events (id, created_at) VALUES (1, '2026-01-01 08:00:00'), (2, '2026-01-01 08:00:00'), (3, '2026-01-01 08:00:01'), (4, '2026-01-01 08:00:02.500');
		INSERT INTO events (id) VALUES (5), (6);
		UPDATE events SET created_at = datetime(created_at, '+1 year') WHERE id IN (5, 6);`)
	base := "SELECT id, created_at FROM events"
	for _, size := range []int{1, 2} {
		asc := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "ASC"}}, KeyColumns: []string{"id"}}
		assertIDs(t, "asc", pageAllSQLite(t, r, conn, base, asc, size), []int64{1, 2, 3, 4, 5, 6})
		desc := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "created_at", Direction: "DESC"}}, KeyColumns: []string{"id"}}
		assertIDs(t, "desc", pageAllSQLite(t, r, conn, base, desc, size), []int64{5, 6, 4, 3, 1, 2})
	}
}

// NULL sort keys sort first ascending in SQLite. They must neither stop the
// cursor nor disappear from later pages.
func TestKeysetPaginationSQLiteNullableSortColumn(t *testing.T) {
	r, conn := newKeysetSQLite(t, `
		CREATE TABLE items (id INTEGER PRIMARY KEY, v INTEGER);
		INSERT INTO items (id, v) VALUES (1, NULL), (2, 1), (3, 2), (4, NULL), (5, 1), (6, NULL);`)
	base := "SELECT id, v FROM items"
	for _, size := range []int{1, 2, 4} {
		asc := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "v", Direction: "ASC"}}, KeyColumns: []string{"id"}}
		assertIDs(t, "asc", pageAllSQLite(t, r, conn, base, asc, size), []int64{1, 4, 6, 2, 5, 3})
		desc := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "v", Direction: "DESC"}}, KeyColumns: []string{"id"}}
		assertIDs(t, "desc", pageAllSQLite(t, r, conn, base, desc, size), []int64{3, 2, 5, 1, 4, 6})
		descID := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "v", Direction: "ASC"}, {Column: "id", Direction: "DESC"}}}
		assertIDs(t, "asc v, desc id", pageAllSQLite(t, r, conn, base, descID, size), []int64{6, 4, 1, 5, 2, 3})
	}
}
