package demo

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/surface/httpcontrol"
	_ "modernc.org/sqlite"
)

// Deterministic demo credentials so quickstarts, curl snippets, and Playwright tests work out of the box.
const (
	DemoPassword           = "demo"
	DemoConsumerAIToken    = "bsql_c_demo_ai_assistant_01"
	DemoConsumerReaderKey  = "bsql_c_demo_orders_reader_01"
	DemoAuthorToken        = "bsql_a_demo_author_01"
	DemoReviewerToken      = "bsql_a_demo_reviewer_01"
	DemoAliceOBOToken      = "bsql_a_demo_alice_01"
	DemoBobOBOToken        = "bsql_a_demo_bob_01"
	DemoAdminToken         = "bsql_a_demo_admin_01"
	DemoDatasourceID       = "demo-commerce"
)

// SeededInfo summarizes credentials & endpoints created by Seed.
type SeededInfo struct {
	BusinessDB  *sql.DB
	Datasource  string
	PendingCand string
}

// Seed initializes the embedded sample business SQLite DB plus accounts, datasources,
// 4 governed APIs (including pending customer-profiles v2 removing `tier`), 2 consumers, and bindings.
func Seed(ctx context.Context, st store.Store, gov *governance.Service) (*SeededInfo, error) {
	bizDB, err := sql.Open("sqlite", "file:bastion_demo_biz?mode=memory&cache=shared")
	if err != nil {
		return nil, fmt.Errorf("open demo business sqlite: %w", err)
	}
	bizDB.SetMaxOpenConns(1)

	if err := initBusinessTables(ctx, bizDB); err != nil {
		_ = bizDB.Close()
		return nil, err
	}

	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          DemoDatasourceID,
		Name:        "Commerce Demo SQLite",
		Dialect:     "sqlite",
		Environment: "prod",
		Status:      "healthy",
		OwnerTeam:   "commerce",
	}, store.DatasourceConnection{RawPath: "file:bastion_demo_biz?mode=memory&cache=shared"}); err != nil {
		_ = bizDB.Close()
		return nil, err
	}

	pwHash, err := httpcontrol.HashPassword(DemoPassword)
	if err != nil {
		_ = bizDB.Close()
		return nil, err
	}

	accounts := []struct {
		rec   store.AccountRecord
		token string
	}{
		{
			rec: store.AccountRecord{
				ID: "admin", Name: "Platform Admin", Kind: "human",
				Roles: []string{"admin", "reviewer", "author"}, Team: "platform", Status: "active", PasswordHash: pwHash,
			},
			token: DemoAdminToken,
		},
		{
			rec: store.AccountRecord{
				ID: "reviewer", Name: "Security Reviewer", Kind: "human",
				Roles: []string{"reviewer"}, Team: "security", Status: "active", PasswordHash: pwHash,
			},
			token: DemoReviewerToken,
		},
		{
			rec: store.AccountRecord{
				ID: "author", Name: "API Author", Kind: "human",
				Roles: []string{"author"}, Team: "commerce", Status: "active", PasswordHash: pwHash,
			},
			token: DemoAuthorToken,
		},
		{
			rec: store.AccountRecord{
				ID: "alice", Name: "Alice Chen", Kind: "human",
				Roles: []string{"author"}, Team: "sales", Department: "sales", Region: "cn-east", Status: "active", PasswordHash: pwHash,
			},
			token: DemoAliceOBOToken,
		},
		{
			rec: store.AccountRecord{
				ID: "bob", Name: "Bob Miller", Kind: "human",
				Roles: []string{"viewer"}, Team: "finance", Department: "finance", Region: "us-west", Status: "active", PasswordHash: pwHash,
			},
			token: DemoBobOBOToken,
		},
	}

	for _, a := range accounts {
		if err := st.UpsertAccount(ctx, a.rec); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
		if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{
			ID:        "atok_" + a.rec.ID,
			AccountID: a.rec.ID,
			Name:      "demo-" + a.rec.ID,
			Prefix:    a.token[:12],
			TokenHash: hash.SHA256Hex([]byte(a.token)),
		}); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
	}

	// Consumers + credentials
	consumers := []struct {
		rec store.ConsumerRecord
		tok string
	}{
		{rec: store.ConsumerRecord{ID: "demo-ai-assistant", Name: "Demo AI Assistant", Kind: "agent", Team: "ai", Status: "active"}, tok: DemoConsumerAIToken},
		{rec: store.ConsumerRecord{ID: "demo-orders-reader", Name: "Demo Orders Reader", Kind: "service", Team: "commerce", Status: "active"}, tok: DemoConsumerReaderKey},
	}
	for _, c := range consumers {
		if err := st.UpsertConsumer(ctx, c.rec); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
		if err := st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
			ID:         "cred_" + c.rec.ID,
			ConsumerID: c.rec.ID,
			Name:       "demo-key",
			Prefix:     c.tok[:12],
			SecretHash: hash.SHA256Hex([]byte(c.tok)),
		}); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
	}

	// API definitions & active v1 releases
	defs := demoAPIDefinitions()
	for _, item := range defs {
		defBytes, _ := json.Marshal(item.Def)
		defHash, _ := hash.DefinitionHash(item.Def)
		if err := st.UpsertAPI(ctx, store.APIRecord{
			ID:              item.Def.API.ID,
			Name:            item.Def.API.Name,
			OwnerTeam:       "commerce",
			OwnerID:         "author",
			ActiveReleaseNo: 1,
			AcceptanceCases: item.AcceptanceJSON,
		}); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
		for _, env := range []string{"dev", "prod"} {
			if err := st.CreateRelease(ctx, store.ReleaseRecord{
				APIID:          item.Def.API.ID,
				ReleaseNo:      1,
				Environment:    env,
				DefinitionJSON: defBytes,
				DefinitionHash: defHash,
				CreatedBy:      "admin",
			}); err != nil {
				_ = bizDB.Close()
				return nil, err
			}
		}
	}

	// Access bindings for demo-ai-assistant & demo-orders-reader
	bindings := []store.AccessBindingRecord{
		{ID: "bind_ai_commerce", ConsumerID: "demo-ai-assistant", APIID: "commerce-orders", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_regional", ConsumerID: "demo-ai-assistant", APIID: "regional-orders", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_customers", ConsumerID: "demo-ai-assistant", APIID: "customer-profiles", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_restock", ConsumerID: "demo-ai-assistant", APIID: "inventory-restock", Environment: "prod", RateLimitPerMin: 60, ApprovedBy: "admin"},
		{ID: "bind_reader_commerce", ConsumerID: "demo-orders-reader", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"id", "order_no", "status", "total_cents", "region"}, RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_reader_customers", ConsumerID: "demo-orders-reader", APIID: "customer-profiles", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
	}
	for _, b := range bindings {
		if err := st.UpsertBinding(ctx, b); err != nil {
			_ = bizDB.Close()
			return nil, err
		}
	}

	// Create a pending candidate (v2 removing `tier` on customer-profiles in prod) for the Reviewer Workbench demo!
	pendingCandID := ""
	if gov != nil {
		authorAcc, _ := st.GetAccount(ctx, "author")
		v2Def := defs[2].Def // customer-profiles
		v2Def.Fields = []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "name", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "email", Type: "TEXT", Permission: contract.FieldMasked, Mask: "email"},
			{Name: "phone", Type: "TEXT", Permission: contract.FieldMasked, Mask: "phone"},
			{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "ssn_last4", Type: "TEXT", Permission: contract.FieldDenied},
		}
		v2Def.SQL = "SELECT id, name, email, phone, region FROM customers WHERE region = COALESCE(:region, region) ORDER BY id ASC"
		if cand, _, pErr := gov.ProposeCandidate(ctx, authorAcc, governance.ViaHTTP, "customer-profiles", "prod", v2Def, nil); pErr == nil && cand != nil {
			pendingCandID = cand.ID
		}
	}

	_ = st.EventBus().Publish(ctx, store.DomainEvent{
		Type: "release.activated",
	})

	return &SeededInfo{
		BusinessDB:  bizDB,
		Datasource:  DemoDatasourceID,
		PendingCand: pendingCandID,
	}, nil
}

func initBusinessTables(ctx context.Context, db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS customers (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT NOT NULL,
			phone TEXT NOT NULL,
			tier TEXT NOT NULL,
			region TEXT NOT NULL,
			ssn_last4 TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS orders (
			id INTEGER PRIMARY KEY,
			order_no TEXT NOT NULL,
			customer_id INTEGER NOT NULL,
			customer_email TEXT NOT NULL,
			status TEXT NOT NULL,
			total_cents INTEGER NOT NULL,
			region TEXT NOT NULL,
			department TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS inventory (
			sku TEXT PRIMARY KEY,
			product_name TEXT NOT NULL,
			stock_qty INTEGER NOT NULL,
			warehouse TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`INSERT OR REPLACE INTO customers (id, name, email, phone, tier, region, ssn_last4) VALUES
			(1, 'Lin Mei', 'lin.mei@example.com', '+86-13800138001', 'vip', 'cn-east', '4812'),
			(2, 'Zhang Wei', 'zhang.wei@example.com', '+86-13800138002', 'standard', 'cn-north', '9021'),
			(3, 'Sarah Adams', 'sarah.adams@example.com', '+1-4155550191', 'vip', 'us-west', '1144'),
			(4, 'Alex Park', 'alex.park@example.com', '+1-2125550148', 'standard', 'us-west', '7753')`,
		`INSERT OR REPLACE INTO orders (id, order_no, customer_id, customer_email, status, total_cents, region, department, created_at) VALUES
			(101, 'ORD-2026-0101', 1, 'lin.mei@example.com', 'paid', 18900, 'cn-east', 'sales', '2026-10-01T10:00:00Z'),
			(102, 'ORD-2026-0102', 1, 'lin.mei@example.com', 'shipped', 4200, 'cn-east', 'sales', '2026-10-02T11:30:00Z'),
			(103, 'ORD-2026-0103', 2, 'zhang.wei@example.com', 'paid', 25900, 'cn-north', 'sales', '2026-10-03T08:15:00Z'),
			(104, 'ORD-2026-0104', 3, 'sarah.adams@example.com', 'paid', 64000, 'us-west', 'finance', '2026-10-04T14:20:00Z'),
			(105, 'ORD-2026-0105', 4, 'alex.park@example.com', 'pending', 9900, 'us-west', 'finance', '2026-10-05T16:45:00Z'),
			(106, 'ORD-2026-0106', 3, 'sarah.adams@example.com', 'shipped', 12800, 'us-west', 'finance', '2026-10-06T09:10:00Z')`,
		`INSERT OR REPLACE INTO inventory (sku, product_name, stock_qty, warehouse, updated_at) VALUES
			('SKU-100', 'Edge Router Pro', 42, 'shanghai-1', '2026-10-01T00:00:00Z'),
			('SKU-200', 'ZeroTrust HSM Key', 18, 'oregon-2', '2026-10-02T00:00:00Z'),
			('SKU-300', 'Smart Gateway Mini', 95, 'shanghai-1', '2026-10-03T00:00:00Z'),
			('SKU-400', 'Audit Log Appliance', 7, 'oregon-2', '2026-10-04T00:00:00Z')`,
	}
	for _, s := range stmts {
		if _, err := db.ExecContext(ctx, s); err != nil {
			return fmt.Errorf("seed demo business table: %w", err)
		}
	}
	return nil
}

type demoAPIItem struct {
	Def            contract.APIDefinition
	AcceptanceJSON string
}

func demoAPIDefinitions() []demoAPIItem {
	return []demoAPIItem{
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID:          "commerce-orders",
					Name:        "Commerce Orders Query",
					Description: "List paid or shipped commerce orders with masked customer emails and keyset pagination.",
					Kind:        contract.KindSQLRead,
					Toolset:     "commerce",
					Method:      "GET",
					Path:        "/commerce/orders",
					DataSource:  DemoDatasourceID,
					Limits:      contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
					Pagination: &contract.PaginationConfig{
						Mode:            "keyset",
						DefaultPageSize: 3,
						MaxPageSize:     50,
						OrderBy:         []contract.OrderBySpec{{Column: "id", Direction: "ASC"}},
					},
				},
				SQL: `SELECT id, order_no, customer_email, status, total_cents, region, created_at FROM orders WHERE (:status = '' OR status = :status)`,
				Params: []params.ParamDef{
					{Name: "status", Type: "STRING", Required: false, Default: ""},
				},
				Fields: []contract.FieldDef{
					{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
					{Name: "order_no", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "customer_email", Type: "TEXT", Permission: contract.FieldMasked, Mask: "email", Sensitive: true},
					{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "total_cents", Type: "INTEGER", Permission: contract.FieldAllowed},
					{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "created_at", Type: "TEXT", Permission: contract.FieldAllowed},
				},
			},
			AcceptanceJSON: `[{"name":"list-paid-orders","params":{"status":"paid"},"expectMinRows":1}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID:          "regional-orders",
					Name:        "Regional Orders (OBO Row-Scoped)",
					Description: "Requires human OBO delegation token and automatically filters orders by caller region/department.",
					Kind:        contract.KindSQLRead,
					Toolset:     "commerce",
					Method:      "GET",
					Path:        "/commerce/regional-orders",
					DataSource:  DemoDatasourceID,
					Limits:      contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
					Agentic: &contract.AgenticConfig{
						OBOEnabled:  true,
						OBORequired: true,
						RowScope: &contract.RowScopeSpec{
							RegionColumn: "region",
						},
					},
				},
				SQL: `SELECT id, order_no, status, total_cents, region, department FROM orders ORDER BY id ASC`,
				Fields: []contract.FieldDef{
					{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
					{Name: "order_no", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "total_cents", Type: "INTEGER", Permission: contract.FieldAllowed},
					{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "department", Type: "TEXT", Permission: contract.FieldAllowed},
				},
			},
			AcceptanceJSON: `[{"name":"alice-cn-east-scope","oboUserId":"alice","expectMinRows":1}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID:          "customer-profiles",
					Name:        "Customer Profiles",
					Description: "Fetch governed customer records with email/phone masking and denied SSN digits.",
					Kind:        contract.KindSQLRead,
					Toolset:     "crm",
					Method:      "GET",
					Path:        "/crm/customers",
					DataSource:  DemoDatasourceID,
					Limits:      contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
				},
				SQL: `SELECT id, name, email, phone, tier, region FROM customers WHERE (:region = '' OR region = :region) ORDER BY id ASC`,
				Params: []params.ParamDef{
					{Name: "region", Type: "STRING", Required: false, Default: ""},
				},
				Fields: []contract.FieldDef{
					{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
					{Name: "name", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "email", Type: "TEXT", Permission: contract.FieldMasked, Mask: "email", Sensitive: true},
					{Name: "phone", Type: "TEXT", Permission: contract.FieldMasked, Mask: "phone", Sensitive: true},
					{Name: "tier", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
					{Name: "ssn_last4", Type: "TEXT", Permission: contract.FieldDenied},
				},
			},
			AcceptanceJSON: `[{"name":"list-customers","params":{},"expectMinRows":1,"forbiddenFields":["ssn_last4"]}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID:          "inventory-restock",
					Name:        "Inventory Restock (Governed Write)",
					Description: "Bounded transactional inventory stock adjustment with dry-run, batch threshold, and idempotency.",
					Kind:        contract.KindSQLWrite,
					Toolset:     "inventory",
					Method:      "POST",
					Path:        "/inventory/restock",
					DataSource:  DemoDatasourceID,
					Limits:      contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50, BatchThreshold: 5},
				},
				SQL: `UPDATE inventory SET stock_qty = stock_qty + :delta WHERE sku = :sku`,
				Params: []params.ParamDef{
					{Name: "sku", Type: "STRING", Required: true},
					{Name: "delta", Type: "INTEGER", Required: true},
				},
			},
			AcceptanceJSON: `[{"name":"dry-run-restock","params":{"sku":"SKU-100","delta":5},"dryRun":true}]`,
		},
	}
}
