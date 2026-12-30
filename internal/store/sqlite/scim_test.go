package sqlite_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestSCIMExternalIDUniquenessAndOwnershipPreservation(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)

	// Multiple local accounts with empty external_id are allowed.
	for _, id := range []string{"local-1", "local-2"} {
		if err := st.UpsertAccount(ctx, store.AccountRecord{
			ID: id, Name: id, Kind: store.KindHuman, Roles: []string{rbac.RoleViewer}, Status: store.StatusActive,
		}); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", id, err)
		}
	}

	// Provision SCIM account with external_id.
	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "alice", Name: "Alice", Kind: store.KindHuman, Roles: []string{rbac.RoleAuthor},
		Status: store.StatusActive, ExternalID: "ext-alice", ManagedBy: "scim",
	}); err != nil {
		t.Fatalf("UpsertAccount(alice): %v", err)
	}

	// Duplicate non-empty external_id must fail unique index.
	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "alice-dup", Name: "Alice Dup", Kind: store.KindHuman, Roles: []string{rbac.RoleViewer},
		Status: store.StatusActive, ExternalID: "ext-alice", ManagedBy: "scim",
	}); err == nil {
		t.Fatal("expected unique constraint error on duplicate external_id")
	}

	// Lookup by external_id works and empty returns nil.
	got, err := st.GetAccountByExternalID(ctx, "ext-alice")
	if err != nil || got == nil || got.ID != "alice" || got.ManagedBy != "scim" {
		t.Fatalf("GetAccountByExternalID(ext-alice) = (%+v, %v)", got, err)
	}
	if empty, err := st.GetAccountByExternalID(ctx, ""); err != nil || empty != nil {
		t.Fatalf("GetAccountByExternalID('') = (%+v, %v), want nil", empty, err)
	}

	// UpsertAccount with empty ExternalID and ManagedBy must preserve SCIM ownership.
	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "alice", Name: "Alice Renamed", Kind: store.KindHuman, Roles: []string{rbac.RoleReviewer}, Status: store.StatusActive,
	}); err != nil {
		t.Fatalf("UpsertAccount preserve test: %v", err)
	}
	after, err := st.GetAccount(ctx, "alice")
	if err != nil || after == nil {
		t.Fatalf("GetAccount(alice) = (%+v, %v)", after, err)
	}
	if after.ExternalID != "ext-alice" || after.ManagedBy != "scim" {
		t.Fatalf("expected external_id=ext-alice managed_by=scim, got external_id=%q managed_by=%q", after.ExternalID, after.ManagedBy)
	}
	if after.Name != "Alice Renamed" {
		t.Fatalf("expected updated name, got %q", after.Name)
	}
}

func TestCountActivePlatformAdmins(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)

	accounts := []store.AccountRecord{
		{ID: "admin-1", Name: "Admin 1", Kind: store.KindHuman, Roles: []string{rbac.RolePlatformAdmin}, Status: store.StatusActive},
		{ID: "admin-2", Name: "Admin 2", Kind: store.KindHuman, Roles: []string{rbac.RoleAdmin}, Status: store.StatusActive},
		{ID: "admin-disabled", Name: "Disabled", Kind: store.KindHuman, Roles: []string{rbac.RolePlatformAdmin}, Status: store.StatusDisabled},
		{ID: "author-1", Name: "Author", Kind: store.KindHuman, Roles: []string{rbac.RoleAuthor}, Status: store.StatusActive},
	}
	for _, acc := range accounts {
		if err := st.UpsertAccount(ctx, acc); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", acc.ID, err)
		}
	}
	cnt, err := st.CountActivePlatformAdmins(ctx)
	if err != nil {
		t.Fatalf("CountActivePlatformAdmins: %v", err)
	}
	if cnt != 2 {
		t.Fatalf("expected 2 active platform admins, got %d", cnt)
	}
}

func TestSCIMGroupCRUDAndMembers(t *testing.T) {
	ctx := context.Background()
	st := newRuntimeStateStore(t)

	if err := st.UpsertSCIMGroup(ctx, store.SCIMGroupRecord{
		ID: "grp_eng", ExternalID: "ext-eng", DisplayName: "engineering", Members: []string{"alice", "bob", "alice"},
	}); err != nil {
		t.Fatalf("UpsertSCIMGroup: %v", err)
	}
	if err := st.UpsertSCIMGroup(ctx, store.SCIMGroupRecord{
		ID: "grp_ops", ExternalID: "ext-ops", DisplayName: "ops", Members: []string{"alice"},
	}); err != nil {
		t.Fatalf("UpsertSCIMGroup ops: %v", err)
	}

	g, err := st.GetSCIMGroup(ctx, "grp_eng")
	if err != nil || g == nil {
		t.Fatalf("GetSCIMGroup: (%+v, %v)", g, err)
	}
	if !slices.Equal(g.Members, []string{"alice", "bob"}) {
		t.Fatalf("expected deduplicated members [alice bob], got %v", g.Members)
	}

	all, err := st.ListSCIMGroups(ctx)
	if err != nil || len(all) != 2 {
		t.Fatalf("ListSCIMGroups: len=%d err=%v", len(all), err)
	}

	aliceGroups, err := st.ListAccountSCIMGroups(ctx, "alice")
	if err != nil || len(aliceGroups) != 2 {
		t.Fatalf("ListAccountSCIMGroups(alice): len=%d err=%v", len(aliceGroups), err)
	}

	if err := st.ReplaceSCIMGroupMembers(ctx, "grp_eng", []string{"carol"}); err != nil {
		t.Fatalf("ReplaceSCIMGroupMembers: %v", err)
	}
	g, err = st.GetSCIMGroup(ctx, "grp_eng")
	if err != nil || !slices.Equal(g.Members, []string{"carol"}) {
		t.Fatalf("expected members [carol], got %+v err=%v", g, err)
	}

	if err := st.ReplaceSCIMGroupMembers(ctx, "missing", []string{"alice"}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing group member replace, got %v", err)
	}

	if err := st.DeleteSCIMGroup(ctx, "grp_eng"); err != nil {
		t.Fatalf("DeleteSCIMGroup: %v", err)
	}
	if got, err := st.GetSCIMGroup(ctx, "grp_eng"); err != nil || got != nil {
		t.Fatalf("expected deleted group nil, got (%+v, %v)", got, err)
	}
	if err := st.DeleteSCIMGroup(ctx, "grp_eng"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected ErrNotFound deleting missing group, got %v", err)
	}
}
