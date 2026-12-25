package sqlast

import "testing"

func TestHasReturningClause(t *testing.T) {
	cases := []struct {
		sql     string
		dialect string
		want    bool
	}{
		{"INSERT INTO orders (id) VALUES (1) RETURNING id", "postgresql", true},
		{"UPDATE orders SET status='done' WHERE id=1 returning *", "postgresql", true},
		{"DELETE FROM orders WHERE id=1\nRETURNING id", "sqlite", true},
		{"INSERT INTO orders (note) VALUES ('returning item')", "postgresql", false},
		{"INSERT INTO orders (note) VALUES ('it''s returning') -- comment", "postgresql", false},
		{"UPDATE orders SET note = 'x' /* RETURNING id */ WHERE id = 1", "postgresql", false},
		{"UPDATE orders SET note = $$returning id$$ WHERE id = 1", "postgresql", false},
		{"UPDATE orders SET returning_flag = 1 WHERE id = 1", "postgresql", false},
		{"UPDATE orders SET \"returning\" = 'yes' WHERE id = 1", "postgresql", false},
		{"UPDATE orders SET note = 'a' WHERE id = 1 -- RETURNING id", "postgresql", false},
	}
	for _, tc := range cases {
		if got := HasReturningClause(tc.sql, tc.dialect); got != tc.want {
			t.Errorf("HasReturningClause(%q, %q) = %v, want %v", tc.sql, tc.dialect, got, tc.want)
		}
	}
}
