package demo

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	_ "modernc.org/sqlite"
)

const (
	DemoPassword          = "demo"
	DemoConsumerAIToken   = "bsql_c_demo_ai_assistant_01"
	DemoConsumerReaderKey = "bsql_c_demo_orders_reader_01"
	DemoAuthorToken       = "bsql_a_demo_author_01"
	DemoReviewerToken     = "bsql_a_demo_reviewer_01"
	DemoAliceOBOToken     = "bsql_a_demo_alice_01"
	DemoBobOBOToken       = "bsql_a_demo_bob_01"
	DemoAdminToken        = "bsql_a_demo_admin_01"
	DemoDatasourceID      = "demo-commerce"
	devDatasourceID       = "demo-commerce-dev"
)

type SeededInfo struct {
	BusinessDB              *sql.DB
	devBusinessDB           *sql.DB
	Datasource, PendingCand string
}

// Close releases the connections keeping each environment's in-memory database alive.
func (s *SeededInfo) Close() error {
	return errors.Join(s.BusinessDB.Close(), s.devBusinessDB.Close())
}

func seedBusinessDatasource(ctx context.Context, st store.Store, id, name, env string) (*sql.DB, error) {
	bizDSN := fmt.Sprintf("file:bastion_demo_biz_%s?mode=memory&cache=shared", ids.Hex(6))
	bizDB, err := sql.Open("sqlite", bizDSN)
	if err != nil {
		return nil, fmt.Errorf("open demo business sqlite: %w", err)
	}
	bizDB.SetMaxOpenConns(1)
	if err := initBusinessTables(ctx, bizDB); err != nil {
		_ = bizDB.Close()
		return nil, err
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: id, Name: name, Dialect: "sqlite", Environment: env, Status: "healthy", OwnerTeam: "commerce",
	}, store.DatasourceConnection{RawPath: bizDSN}); err != nil {
		_ = bizDB.Close()
		return nil, err
	}
	return bizDB, nil
}

func Seed(ctx context.Context, st store.Store, gov *governance.Service) (*SeededInfo, error) {
	prodDB, err := seedBusinessDatasource(ctx, st, DemoDatasourceID, "Commerce Demo SQLite", "prod")
	if err != nil {
		return nil, err
	}
	devDB, err := seedBusinessDatasource(ctx, st, devDatasourceID, "Commerce Dev SQLite", "dev")
	if err != nil {
		_ = prodDB.Close()
		return nil, err
	}
	seeded := &SeededInfo{BusinessDB: prodDB, devBusinessDB: devDB, Datasource: DemoDatasourceID}
	fail := func(err error) (*SeededInfo, error) { _ = seeded.Close(); return nil, err }
	pwHash, err := authn.HashPassword(DemoPassword)
	if err != nil {
		return fail(err)
	}
	accounts := []struct {
		rec   store.AccountRecord
		token string
	}{
		{store.AccountRecord{ID: "admin", Name: "Platform Admin", Kind: store.KindHuman, Roles: []string{rbac.RoleAdmin, rbac.RoleReviewer, rbac.RoleAuthor}, Team: "platform", Status: store.StatusActive, PasswordHash: pwHash}, DemoAdminToken},
		{store.AccountRecord{ID: "reviewer", Name: "Security Reviewer", Kind: store.KindHuman, Roles: []string{rbac.RoleReviewer}, Team: "security", Status: store.StatusActive, PasswordHash: pwHash}, DemoReviewerToken},
		{store.AccountRecord{ID: "author", Name: "API Author", Kind: store.KindHuman, Roles: []string{rbac.RoleAuthor}, Team: "commerce", Status: store.StatusActive, PasswordHash: pwHash}, DemoAuthorToken},
		{store.AccountRecord{ID: "alice", Name: "Alice Chen", Kind: store.KindHuman, Roles: []string{rbac.RoleAuthor}, Team: "sales", Department: "sales", Region: "cn-east", Status: store.StatusActive, PasswordHash: pwHash}, DemoAliceOBOToken},
		{store.AccountRecord{ID: "bob", Name: "Bob Miller", Kind: store.KindHuman, Roles: []string{rbac.RoleViewer}, Team: "finance", Department: "finance", Region: "us-west", Status: store.StatusActive, PasswordHash: pwHash}, DemoBobOBOToken},
	}
	// Demo tokens follow the same never-permanent rule as issued ones; the demo
	// store is in-memory and reseeded on every start, so the seed lifetime only
	// needs to outlive a demo session.
	now := time.Now().UTC()
	authorExp, consumerExp := now.Add(30*24*time.Hour), now.Add(90*24*time.Hour)
	for _, a := range accounts {
		if err := st.UpsertAccount(ctx, a.rec); err != nil {
			return fail(err)
		}
		if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{
			ID: "atok_" + a.rec.ID, AccountID: a.rec.ID, Name: "demo-" + a.rec.ID, Prefix: authn.KnownToken(a.token).Prefix, TokenHash: authn.KnownToken(a.token).Hash, ExpiresAt: &authorExp,
		}); err != nil {
			return fail(err)
		}
	}
	consumers := []struct {
		rec store.ConsumerRecord
		tok string
	}{
		{store.ConsumerRecord{ID: "demo-ai-assistant", Name: "Demo AI Assistant", Kind: store.KindAgent, Team: "ai", Status: store.StatusActive}, DemoConsumerAIToken},
		{store.ConsumerRecord{ID: "demo-orders-reader", Name: "Demo Orders Reader", Kind: store.KindService, Team: "commerce", Status: store.StatusActive}, DemoConsumerReaderKey},
	}
	for _, c := range consumers {
		if err := st.UpsertConsumer(ctx, c.rec); err != nil {
			return fail(err)
		}
		if err := st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{
			ID: "cred_" + c.rec.ID, ConsumerID: c.rec.ID, Name: "demo-key", Prefix: authn.KnownToken(c.tok).Prefix, SecretHash: authn.KnownToken(c.tok).Hash, ExpiresAt: &consumerExp,
		}); err != nil {
			return fail(err)
		}
	}
	defs := demoAPIDefinitions()
	for _, item := range defs {
		if err := st.UpsertAPI(ctx, store.APIRecord{
			ID: item.Def.API.ID, Name: item.Def.API.Name, OwnerTeam: "commerce", OwnerID: "author", ActiveReleaseNo: 1, AcceptanceCases: item.AcceptanceJSON,
		}); err != nil {
			return fail(err)
		}
		for _, env := range []string{"dev", "prod"} {
			def := item.Def
			if env == "dev" {
				def.API.DataSource = devDatasourceID
			}
			defBytes, err := json.Marshal(def)
			if err != nil {
				return fail(err)
			}
			defHash, err := hash.DefinitionHash(def)
			if err != nil {
				return fail(err)
			}
			if err := st.CreateRelease(ctx, store.ReleaseRecord{
				APIID: item.Def.API.ID, ReleaseNo: 1, Environment: env, DefinitionJSON: defBytes, DefinitionHash: defHash, CreatedBy: "admin",
			}); err != nil {
				return fail(err)
			}
		}
	}
	for _, b := range []store.AccessBindingRecord{
		{ID: "bind_ai_commerce", ConsumerID: "demo-ai-assistant", APIID: "commerce-orders", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_regional", ConsumerID: "demo-ai-assistant", APIID: "regional-orders", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_customers", ConsumerID: "demo-ai-assistant", APIID: "customer-profiles", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_ai_restock", ConsumerID: "demo-ai-assistant", APIID: "inventory-restock", Environment: "prod", RateLimitPerMin: 60, ApprovedBy: "admin"},
		{ID: "bind_reader_commerce", ConsumerID: "demo-orders-reader", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"id", "order_no", "status", "total_cents", "region"}, RateLimitPerMin: 120, ApprovedBy: "admin"},
		{ID: "bind_reader_customers", ConsumerID: "demo-orders-reader", APIID: "customer-profiles", Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin"},
	} {
		if err := st.UpsertBinding(ctx, b); err != nil {
			return fail(err)
		}
	}
	if gov != nil {
		authorAcc, _ := st.GetAccount(ctx, "author")
		v2 := defs[2].Def
		v2.Fields = []contract.FieldDef{
			fld("id", "INTEGER"), fld("name", "TEXT"), masked("email", "email"), masked("phone", "phone"),
			fld("region", "TEXT"), {Name: "ssn_last4", Type: "TEXT", Permission: contract.FieldDenied},
		}
		v2.SQL = "SELECT id, name, email, phone, region FROM customers WHERE region = COALESCE(:region, region) ORDER BY id ASC"
		if cand, _, pErr := gov.ProposeCandidate(ctx, authorAcc, governance.ViaHTTP, "customer-profiles", "prod", v2, nil); pErr == nil && cand != nil {
			seeded.PendingCand = cand.ID
		}
		if bobAcc, _ := st.GetAccount(ctx, "bob"); bobAcc != nil {
			_, _ = gov.SubmitAccessRequest(ctx, bobAcc, "demo-orders-reader", "regional-orders", "prod",
				[]string{"id", "order_no", "status", "total_cents", "region"}, 60, "Finance quarterly regional order reconciliation")
		}
		for _, comp := range demoComponents() {
			if cErr := st.UpsertComponent(ctx, comp); cErr != nil {
				return fail(fmt.Errorf("seed demo component %s: %w", comp.ID, cErr))
			}
		}
	}
	_ = st.EventBus().Publish(ctx, store.DomainEvent{Type: "release.activated"})
	return seeded, nil
}

func demoComponents() []store.ComponentRecord {
	return []store.ComponentRecord{
		{
			ID:          "comp_param_order_status",
			Kind:        "param_schema",
			Name:        "Order Status Query Param",
			Description: "Standardized query parameter schema with fulfillment enum validation.",
			SpecJSON:    json.RawMessage(`{"params":[{"name":"status","type":"STRING","source":"QUERY","required":false,"default":"","enum":["paid","pending","shipped","refunded"],"example":"paid"}]}`),
			CreatedBy:   "admin",
		},
		{
			ID:          "comp_mask_pii_standard",
			Kind:        "mask_profile",
			Name:        "Standard PII Field Masking",
			Description: "Masks email and phone fields and denies raw SSN last-4 exposure.",
			SpecJSON:    json.RawMessage(`{"fields":[{"name":"customer_email","type":"TEXT","permission":"Masked","mask":"email","sensitive":true},{"name":"email","type":"TEXT","permission":"Masked","mask":"email","sensitive":true},{"name":"phone","type":"TEXT","permission":"Masked","mask":"phone","sensitive":true},{"name":"ssn_last4","type":"TEXT","permission":"Denied","sensitive":true}]}`),
			CreatedBy:   "admin",
		},
		{
			ID:          "comp_obo_region_dept",
			Kind:        "row_scope",
			Name:        "OBO Tenant Region & Dept Scope",
			Description: "Enforces mandatory human OBO delegation with automatic region and department predicates.",
			SpecJSON:    json.RawMessage(`{"agentic":{"oboEnabled":true,"oboRequired":true,"rowScope":{"regionColumn":"region","departmentColumn":"department"}}}`),
			CreatedBy:   "admin",
		},
		{
			ID:          "comp_guard_read_strict",
			Kind:        "guardrail_profile",
			Name:        "Strict Agent Read Guardrail",
			Description: "Caps agent read endpoints to 50 rows, 3000ms query timeout, and keyset pagination.",
			SpecJSON:    json.RawMessage(`{"limits":{"timeoutMs":3000,"maxRows":50},"pagination":{"mode":"keyset","defaultPageSize":10,"maxPageSize":50,"orderBy":[{"column":"id","direction":"ASC"}]}}`),
			CreatedBy:   "admin",
		},
	}
}

func fld(name, typ string) contract.FieldDef {
	return contract.FieldDef{Name: name, Type: typ, Permission: contract.FieldAllowed}
}
func masked(name, mask string) contract.FieldDef {
	return contract.FieldDef{Name: name, Type: "TEXT", Permission: contract.FieldMasked, Mask: mask, Sensitive: true}
}

func initBusinessTables(ctx context.Context, db *sql.DB) error {
	for _, s := range []string{
		`CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, tier TEXT NOT NULL, region TEXT NOT NULL, ssn_last4 TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, order_no TEXT NOT NULL, customer_id INTEGER NOT NULL, customer_email TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL, region TEXT NOT NULL, department TEXT NOT NULL, created_at TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS inventory (sku TEXT PRIMARY KEY, product_name TEXT NOT NULL, stock_qty INTEGER NOT NULL, warehouse TEXT NOT NULL, updated_at TEXT NOT NULL)`,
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
	} {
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
	lim := contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50}
	return []demoAPIItem{
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID: "commerce-orders", Name: "Commerce Orders Query", Description: "List paid or shipped commerce orders with masked customer emails and keyset pagination.",
					Kind: contract.KindSQLRead, BusinessDomain: "Orders", Toolset: "commerce", Method: "GET", Path: "/commerce/orders", DataSource: DemoDatasourceID, Limits: lim,
					Pagination: &contract.PaginationConfig{Mode: "keyset", DefaultPageSize: 3, MaxPageSize: 50, OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "ASC"}}},
				},
				SQL:    `SELECT id, order_no, customer_email, status, total_cents, region, created_at FROM orders WHERE (:status = '' OR status = :status)`,
				Params: []params.ParamDef{{Name: "status", Type: "STRING", Required: false, Default: ""}},
				Fields: []contract.FieldDef{fld("id", "INTEGER"), fld("order_no", "TEXT"), masked("customer_email", "email"), fld("status", "TEXT"), fld("total_cents", "INTEGER"), fld("region", "TEXT"), fld("created_at", "TEXT")},
			},
			AcceptanceJSON: `[{"name":"list-paid-orders","params":{"status":"paid"},"expectMinRows":1,"expectValues":{"status":"paid"},"expectTypes":{"id":"integer"},"expectMasked":{"customer_email":"email"}}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID: "regional-orders", Name: "Regional Orders (OBO Row-Scoped)", Description: "Requires human OBO delegation token and automatically filters orders by caller region/department.",
					Kind: contract.KindSQLRead, BusinessDomain: "Orders", Toolset: "commerce", Method: "GET", Path: "/commerce/regional-orders", DataSource: DemoDatasourceID, Limits: lim,
					Agentic: &contract.AgenticConfig{OBOEnabled: true, OBORequired: true, RowScope: &contract.RowScopeSpec{RegionColumn: "region"}},
				},
				SQL:    `SELECT id, order_no, status, total_cents, region, department FROM orders ORDER BY id ASC`,
				Fields: []contract.FieldDef{fld("id", "INTEGER"), fld("order_no", "TEXT"), fld("status", "TEXT"), fld("total_cents", "INTEGER"), fld("region", "TEXT"), fld("department", "TEXT")},
			},
			AcceptanceJSON: `[{"name":"alice-cn-east-scope","oboUserId":"alice","expectMinRows":1,"expectValues":{"region":"cn-east"}},{"name":"delegation-required","expectOk":false,"expectErrorCode":"BASTION_OBO_REQUIRED"}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID: "customer-profiles", Name: "Customer Profiles", Description: "Fetch governed customer records with email/phone masking and denied SSN digits.",
					Kind: contract.KindSQLRead, BusinessDomain: "Customers", Toolset: "crm", Method: "GET", Path: "/crm/customers", DataSource: DemoDatasourceID, Limits: lim,
				},
				SQL:    `SELECT id, name, email, phone, tier, region FROM customers WHERE (:region = '' OR region = :region) ORDER BY id ASC`,
				Params: []params.ParamDef{{Name: "region", Type: "STRING", Required: false, Default: ""}},
				Fields: []contract.FieldDef{fld("id", "INTEGER"), fld("name", "TEXT"), masked("email", "email"), masked("phone", "phone"), fld("tier", "TEXT"), fld("region", "TEXT"), {Name: "ssn_last4", Type: "TEXT", Permission: contract.FieldDenied}},
			},
			AcceptanceJSON: `[{"name":"list-customers","params":{},"expectMinRows":1,"forbiddenFields":["ssn_last4"]}]`,
		},
		{
			Def: contract.APIDefinition{
				API: contract.APIMeta{
					ID: "inventory-restock", Name: "Inventory Restock (Governed Write)", Description: "Bounded transactional inventory stock adjustment with dry-run, batch threshold, and idempotency.",
					Kind: contract.KindSQLWrite, BusinessDomain: "Inventory", Toolset: "inventory", Method: "POST", Path: "/inventory/restock", DataSource: DemoDatasourceID,
					Limits: contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50, BatchThreshold: 5},
				},
				SQL:    `UPDATE inventory SET stock_qty = stock_qty + :delta WHERE sku = :sku`,
				Params: []params.ParamDef{{Name: "sku", Type: "STRING", Required: true}, {Name: "delta", Type: "INTEGER", Required: true}},
			},
			AcceptanceJSON: `[{"name":"dry-run-restock","params":{"sku":"SKU-100","delta":5},"dryRun":true}]`,
		},
	}
}
