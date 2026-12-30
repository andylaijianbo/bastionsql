package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Store) GetAccountByExternalID(ctx context.Context, externalID string) (*store.AccountRecord, error) {
	extID := strings.TrimSpace(externalID)
	if extID == "" {
		return nil, nil
	}
	return queryOne(ctx, s.db, s.q(`SELECT id, name, kind, `+s.textCast("roles_json")+`, team, department, region, status, password_hash, tokens_revoked_before, external_id, managed_by, created_at, updated_at FROM accounts WHERE external_id = ?`), scanAccount(true), extID)
}

func (s *Store) CountActivePlatformAdmins(ctx context.Context) (int, error) {
	rows, err := s.db.QueryContext(ctx, s.q(`SELECT `+s.textCast("roles_json")+` FROM accounts WHERE LOWER(status) = ?`), store.StatusActive)
	if err != nil {
		return 0, err
	}
	defer func() { _ = rows.Close() }()
	count := 0
	for rows.Next() {
		var rolesStr string
		if err := rows.Scan(&rolesStr); err != nil {
			return 0, err
		}
		var roles []string
		if err := json.Unmarshal([]byte(rolesStr), &roles); err != nil {
			continue
		}
		for _, r := range roles {
			norm := strings.ToLower(strings.TrimSpace(r))
			if norm == rbac.RolePlatformAdmin || norm == rbac.RoleAdmin {
				count++
				break
			}
		}
	}
	return count, rows.Err()
}

func (s *Store) UpsertSCIMGroup(ctx context.Context, rec store.SCIMGroupRecord) error {
	id := strings.TrimSpace(rec.ID)
	displayName := strings.TrimSpace(rec.DisplayName)
	if id == "" || displayName == "" {
		return berr.New(berr.CodeValidationFailed, "scim group id and displayName are required")
	}
	extID := strings.TrimSpace(rec.ExternalID)
	now := s.timeArg(time.Now().UTC())

	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, s.q(`
		INSERT INTO scim_groups (id, external_id, display_name, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			external_id = excluded.external_id,
			display_name = excluded.display_name,
			updated_at = excluded.updated_at
	`), id, extID, displayName, now, now); err != nil {
		return err
	}
	if rec.Members != nil {
		if err := replaceGroupMembersTx(ctx, tx, s, id, rec.Members); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.bump(ctx, "scim.group_upserted", "", "", id)
	return nil
}

func (s *Store) GetSCIMGroup(ctx context.Context, id string) (*store.SCIMGroupRecord, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, nil
	}
	g, err := queryOne(ctx, s.ro(), s.q(`SELECT id, external_id, display_name, created_at, updated_at FROM scim_groups WHERE id = ?`), scanSCIMGroup, id)
	if err != nil || g == nil {
		return nil, err
	}
	members, err := s.listSCIMGroupMembers(ctx, id)
	if err != nil {
		return nil, err
	}
	g.Members = members
	return g, nil
}

func (s *Store) GetSCIMGroupByDisplayName(ctx context.Context, name string) (*store.SCIMGroupRecord, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, nil
	}
	g, err := queryOne(ctx, s.ro(), s.q(`SELECT id, external_id, display_name, created_at, updated_at FROM scim_groups WHERE LOWER(display_name) = LOWER(?) LIMIT 1`), scanSCIMGroup, name)
	if err != nil || g == nil {
		return nil, err
	}
	members, err := s.listSCIMGroupMembers(ctx, g.ID)
	if err != nil {
		return nil, err
	}
	g.Members = members
	return g, nil
}

func (s *Store) ListSCIMGroups(ctx context.Context) ([]store.SCIMGroupRecord, error) {
	groups, err := queryAll(ctx, s.ro(), `SELECT id, external_id, display_name, created_at, updated_at FROM scim_groups ORDER BY display_name ASC, id ASC`, scanSCIMGroup)
	if err != nil {
		return nil, err
	}
	if len(groups) == 0 {
		return groups, nil
	}
	if err := s.populateGroupMembers(ctx, groups); err != nil {
		return nil, err
	}
	return groups, nil
}

func (s *Store) DeleteSCIMGroup(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return store.ErrNotFound
	}
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, s.q(`DELETE FROM scim_group_members WHERE group_id = ?`), id); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, s.q(`DELETE FROM scim_groups WHERE id = ?`), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.ErrNotFound
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.bump(ctx, "scim.group_deleted", "", "", id)
	return nil
}

func (s *Store) ReplaceSCIMGroupMembers(ctx context.Context, groupID string, memberIDs []string) error {
	groupID = strings.TrimSpace(groupID)
	if groupID == "" {
		return store.ErrNotFound
	}
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var exists string
	if err := tx.QueryRowContext(ctx, s.q(`SELECT id FROM scim_groups WHERE id = ?`), groupID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return store.ErrNotFound
	} else if err != nil {
		return err
	}
	if err := replaceGroupMembersTx(ctx, tx, s, groupID, memberIDs); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, s.q(`UPDATE scim_groups SET updated_at = ? WHERE id = ?`), s.timeArg(time.Now().UTC()), groupID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.bump(ctx, "scim.members_updated", "", "", groupID)
	return nil
}

func (s *Store) ListAccountSCIMGroups(ctx context.Context, accountID string) ([]store.SCIMGroupRecord, error) {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return nil, nil
	}
	groups, err := queryAll(ctx, s.ro(), s.q(`
		SELECT g.id, g.external_id, g.display_name, g.created_at, g.updated_at
		FROM scim_groups g
		INNER JOIN scim_group_members m ON m.group_id = g.id
		WHERE m.account_id = ?
		ORDER BY g.display_name ASC, g.id ASC
	`), scanSCIMGroup, accountID)
	if err != nil || len(groups) == 0 {
		return groups, err
	}
	if err := s.populateGroupMembers(ctx, groups); err != nil {
		return nil, err
	}
	return groups, nil
}

// ListAccountSCIMGroupRefs returns group metadata (without peer member lists)
// for the given account IDs in a single query.
func (s *Store) ListAccountSCIMGroupRefs(ctx context.Context, accountIDs []string) (map[string][]store.SCIMGroupRecord, error) {
	out := make(map[string][]store.SCIMGroupRecord, len(accountIDs))
	if len(accountIDs) == 0 {
		return out, nil
	}
	ph := make([]string, len(accountIDs))
	args := make([]any, len(accountIDs))
	for i, id := range accountIDs {
		ph[i] = "?"
		args[i] = id
	}
	q := `
		SELECT m.account_id, g.id, g.external_id, g.display_name, g.created_at, g.updated_at
		FROM scim_group_members m
		INNER JOIN scim_groups g ON g.id = m.group_id
		WHERE m.account_id IN (` + strings.Join(ph, ",") + `)
		ORDER BY g.display_name ASC, g.id ASC`
	rows, err := s.ro().QueryContext(ctx, s.qDynamic(q), args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var aid string
		var g store.SCIMGroupRecord
		var cAt, uAt flexTime
		if err := rows.Scan(&aid, &g.ID, &g.ExternalID, &g.DisplayName, &cAt, &uAt); err != nil {
			return nil, err
		}
		g.Members = []string{}
		g.CreatedAt, g.UpdatedAt = cAt.T, uAt.T
		out[aid] = append(out[aid], g)
	}
	return out, rows.Err()
}

func scanSCIMGroup(r rowScanner) (store.SCIMGroupRecord, error) {
	var g store.SCIMGroupRecord
	var cAt, uAt flexTime
	err := r.Scan(&g.ID, &g.ExternalID, &g.DisplayName, &cAt, &uAt)
	g.Members = []string{}
	g.CreatedAt, g.UpdatedAt = cAt.T, uAt.T
	return g, err
}

func (s *Store) listSCIMGroupMembers(ctx context.Context, groupID string) ([]string, error) {
	rows, err := s.ro().QueryContext(ctx, s.q(`SELECT account_id FROM scim_group_members WHERE group_id = ? ORDER BY account_id ASC`), groupID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	members := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		members = append(members, id)
	}
	return members, rows.Err()
}

func (s *Store) populateGroupMembers(ctx context.Context, groups []store.SCIMGroupRecord) error {
	if len(groups) == 0 {
		return nil
	}
	index := make(map[string]int, len(groups))
	ph := make([]string, len(groups))
	args := make([]any, len(groups))
	for i := range groups {
		groups[i].Members = []string{}
		index[groups[i].ID] = i
		ph[i] = "?"
		args[i] = groups[i].ID
	}
	rows, err := s.ro().QueryContext(ctx, s.qDynamic(`SELECT group_id, account_id FROM scim_group_members WHERE group_id IN (`+strings.Join(ph, ",")+`) ORDER BY group_id ASC, account_id ASC`), args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var gid, aid string
		if err := rows.Scan(&gid, &aid); err != nil {
			return err
		}
		if idx, ok := index[gid]; ok {
			groups[idx].Members = append(groups[idx].Members, aid)
		}
	}
	return rows.Err()
}

func replaceGroupMembersTx(ctx context.Context, tx *sql.Tx, s *Store, groupID string, memberIDs []string) error {
	if _, err := tx.ExecContext(ctx, s.q(`DELETE FROM scim_group_members WHERE group_id = ?`), groupID); err != nil {
		return err
	}
	seen := make(map[string]bool, len(memberIDs))
	insQ := s.q(`INSERT INTO scim_group_members (group_id, account_id) VALUES (?, ?)`)
	for _, raw := range memberIDs {
		aid := strings.TrimSpace(raw)
		if aid == "" || seen[aid] {
			continue
		}
		seen[aid] = true
		if _, err := tx.ExecContext(ctx, insQ, groupID, aid); err != nil {
			return err
		}
	}
	return nil
}
