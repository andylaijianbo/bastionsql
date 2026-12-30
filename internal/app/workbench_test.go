package app_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/jackc/pgx/v5"
)

func testWorkbenchStores(t *testing.T, check func(*testing.T, *app.App)) {
	t.Helper()
	t.Run("sqlite", func(t *testing.T) {
		rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:"+t.Name()+"?mode=memory&cache=shared")
		check(t, rt)
	})
	t.Run("postgres", func(t *testing.T) {
		url := os.Getenv("BASTION_TEST_PG_URL")
		if url == "" {
			t.Skip("BASTION_TEST_PG_URL not set")
		}
		schema := ids.New("bastion_workbench_", 8)
		// Register cleanup before building the app so it runs after the app closes its pools.
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			conn, err := pgx.Connect(ctx, url)
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close(ctx)
			if _, err := conn.Exec(ctx, "DROP SCHEMA IF EXISTS "+pgx.Identifier{schema}.Sanitize()+" CASCADE"); err != nil {
				t.Error(err)
			}
		})
		rt, _ := seedConfiguredTestApp(t, bconfig.Config{
			Mode: "test", Role: bconfig.RoleAll, StoreDialect: "postgres", PGURL: url,
			PGSchema: schema, MasterKeyID: "k1", AllowPrivateIP: true, AllowEphemeralKeys: true,
		})
		check(t, rt)
	})
}

func readResult[T any](t *testing.T, rr *httptest.ResponseRecorder) T {
	t.Helper()
	if rr.Code != 200 {
		t.Fatalf("expected HTTP 200, got %d: %s", rr.Code, rr.Body)
	}
	var result T
	if err := json.Unmarshal(rr.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func seedWorkbenchRelease(t *testing.T, rt *app.App, def contract.APIDefinition, fields ...string) {
	t.Helper()
	ctx := context.Background()
	author, err := rt.Store.GetAccount(ctx, "author")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = rt.Governance.SaveAPIDraft(ctx, author, governance.ViaHTTP, def.API.ID, def, nil); err != nil {
		t.Fatal(err)
	}
	if err = rt.Governance.SaveSandboxCase(ctx, author, def.API.ID, governance.SandboxCase{Draft: true, Environment: "dev", Name: "first draft check", ExpectMinRows: 1, ExpectFields: fields}); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(def)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := hash.DefinitionHash(def)
	if err != nil {
		t.Fatal(err)
	}
	if err := rt.Store.CreateRelease(ctx, store.ReleaseRecord{APIID: def.API.ID, Environment: "dev", ReleaseNo: 1, DefinitionJSON: raw, DefinitionHash: digest, CreatedBy: author.ID}); err != nil {
		t.Fatal(err)
	}
}

func TestBatchPromotesWorkflowWithItsUnpublishedDependency(t *testing.T) {
	testWorkbenchStores(t, checkBatchWithWorkflow)
}

func checkBatchWithWorkflow(t *testing.T, rt *app.App) {
	ctx := context.Background()
	leaf := contract.APIDefinition{API: contract.APIMeta{ID: "batch-leaf", Kind: contract.KindSQLRead, Method: "GET", Path: "/batch-leaf", DataSource: "demo-commerce-dev"}, SQL: "SELECT 'pinned' AS label",
		Fields: []contract.FieldDef{{Name: "label", Type: "TEXT", Permission: contract.FieldAllowed}}}
	flow := contract.APIDefinition{API: contract.APIMeta{ID: "batch-flow", Kind: contract.KindWorkflow, Method: "GET", Path: "/batch-flow", Workflow: &contract.WorkflowConfig{
		Steps: []contract.WorkflowStep{
			{ID: "orders", APIID: "commerce-orders", Params: map[string]string{"status": `const:"paid"`}},
			{ID: "lookup", APIID: "batch-leaf", When: &contract.StepCondition{Ref: "steps.orders.status", Equals: json.RawMessage(`"paid"`)}, OnError: "continue"},
			{ID: "unused", APIID: "regional-orders", When: &contract.StepCondition{Ref: "steps.orders.status", Equals: json.RawMessage(`"cancelled"`)}},
		},
		RowsFrom: "orders", Output: map[string]string{"order_no": "row.order_no", "label": "steps.lookup.label", "email": "row.customer_email"},
	}}}
	leaf.API.Cache = &contract.CacheConfig{Enabled: true, TTLSeconds: 300}
	seedWorkbenchRelease(t, rt, flow, "order_no", "label")
	seedWorkbenchRelease(t, rt, leaf, "label")

	call := func(method, path, token string, body any) *httptest.ResponseRecorder {
		return doReq(t, rt.Router, method, path, token, nil, nil, body)
	}
	const path = "/api/v1/release-batches"
	request := map[string]any{"id": "orders-rollout", "name": "Orders rollout", "datasourceMappings": map[string]string{"demo-commerce-dev": "demo-commerce"},
		"items": []map[string]any{
			{"apiId": "batch-flow", "sourceEnvironment": "dev", "releaseNo": 1, "baseReleaseNo": 0},
			{"apiId": "batch-leaf", "sourceEnvironment": "dev", "releaseNo": 1, "baseReleaseNo": 0},
		}}
	if rr := call("POST", path, demo.DemoBobOBOToken, request); rr.Code != 403 {
		t.Fatalf("viewer proposing batch: HTTP %d", rr.Code)
	}
	batch := readResult[store.ReleaseBatch](t, call("POST", path, demo.DemoAuthorToken, request))
	if len(batch.Items) != 2 || batch.Items[1].TargetDatasource != "demo-commerce" {
		t.Fatalf("unexpected batch: %+v", batch)
	}
	retry := readResult[store.ReleaseBatch](t, call("POST", path, demo.DemoAuthorToken, request))
	if !reflect.DeepEqual(batch.Items, retry.Items) {
		t.Fatalf("retry created other candidates: %+v", retry.Items)
	}
	activate := func() *httptest.ResponseRecorder {
		return call("POST", path+"/"+batch.ID+"/activate", demo.DemoAdminToken, nil)
	}
	for i, item := range batch.Items {
		if !item.Passed || item.State != "PROPOSED" {
			t.Fatalf("a new production API must pass acceptance against its batch: %+v", item)
		}
		candidate := "/api/v1/candidates/" + item.CandidateID
		rerun := readResult[struct{ Acceptance governance.AcceptanceReport }](t, call("POST", candidate+"/acceptance", demo.DemoAuthorToken, nil))
		if !rerun.Acceptance.Passed {
			t.Fatalf("rerun resolved the wrong release: %+v", rerun)
		}
		readResult[map[string]any](t, call("POST", candidate+"/approve", demo.DemoAdminToken, map[string]string{"comment": "Reviewed production mapping"}))
		if i == 0 {
			if activate().Code < 400 || call("POST", candidate+"/activate", demo.DemoAdminToken, nil).Code < 400 {
				t.Fatal("partial batch published")
			}
		}
	}
	// Force the second release insert to fail after the first one succeeded.
	db := rt.Store.(interface{ DB() *sql.DB }).DB()
	if _, err := db.Exec("CREATE UNIQUE INDEX fail_second_release ON releases(environment) WHERE environment='prod' AND api_id IN ('batch-flow','batch-leaf')"); err != nil {
		t.Fatal(err)
	}
	if rr := activate(); rr.Code < 400 {
		t.Fatal("batch ignored failed release write")
	}
	for _, item := range batch.Items {
		rel, err := rt.Store.GetActiveRelease(ctx, item.APIID, "prod")
		cand, candErr := rt.Store.GetCandidate(ctx, item.CandidateID)
		if err != nil || candErr != nil || rel != nil || cand.State != "APPROVED" {
			t.Fatalf("partial batch commit: %+v %+v %v %v", rel, cand, err, candErr)
		}
	}
	if _, err := db.Exec("DROP INDEX fail_second_release"); err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		for _, item := range readResult[store.ReleaseBatch](t, activate()).Items {
			if item.State != "ACTIVATED" {
				t.Fatalf("unexpected activated item: %+v", item)
			}
		}
	}
	checkWorkflowCandidateImpact(t, rt, leaf)
	expiry := time.Now().UTC().AddDate(0, 0, 15)
	leafGrant := store.AccessBindingRecord{ID: "grant-leaf", APIID: "batch-leaf", ConsumerID: "demo-ai-assistant", Environment: "prod", ApprovedBy: "admin", RateLimitPerMin: 60, ExpiresAt: &expiry}
	parentGrant := leafGrant
	parentGrant.APIID, parentGrant.ID = "batch-flow", "grant-flow"
	for _, b := range []store.AccessBindingRecord{parentGrant, leafGrant} {
		if err := rt.Store.UpsertBinding(ctx, b); err != nil {
			t.Fatal(err)
		}
	}
	live := func() *httptest.ResponseRecorder {
		return call("GET", "/svc/batch-flow?env=prod", demo.DemoConsumerAIToken, nil)
	}
	body := readResult[struct {
		Data []map[string]string
		Meta struct {
			Metadata struct{ Steps []struct{ ID, State string } }
		}
	}](t, live())
	if len(body.Data) == 0 || body.Data[0]["label"] != "pinned" || body.Data[0]["order_no"] == "" || !strings.Contains(body.Data[0]["email"], "*") {
		t.Fatalf("workflow did not merge the governed child projections: %+v", body.Data)
	}
	if steps := body.Meta.Metadata.Steps; len(steps) != 3 || steps[2].State != "skipped" {
		t.Fatalf("condition trace: %+v", steps)
	}
	repeated := readResult[struct{ Data []map[string]string }](t, live())
	if len(repeated.Data) != len(body.Data) || repeated.Data[0]["label"] != "pinned" {
		t.Fatalf("cached step lost its output: %+v", repeated.Data)
	}
	deps := readResult[struct{ Items []governance.DownstreamAPI }](t, call("GET", "/api/v1/datasources/demo-commerce/downstream?schema=main&table=orders&column=order_no", demo.DemoAuthorToken, nil))
	if !slices.ContainsFunc(deps.Items, func(d governance.DownstreamAPI) bool {
		return d.APIID == "batch-flow" && d.Via == "commerce-orders" && d.Owner == "author" && slices.ContainsFunc(d.Applications, func(a governance.ApplicationOwner) bool { return a.ID == "demo-ai-assistant" })
	}) {
		t.Fatalf("missing indirect owner/application: %+v", deps)
	}
	grantFor := func() governance.GrantAssessment {
		t.Helper()
		list := readResult[struct{ Items []governance.GrantAssessment }](t, call("GET", "/api/v1/grant-reviews?env=prod", demo.DemoAdminToken, nil))
		for _, a := range list.Items {
			if a.Binding.ID == leafGrant.ID {
				return a
			}
		}
		t.Fatal("leaf grant missing from review")
		return governance.GrantAssessment{}
	}
	assessment := grantFor()
	if !slices.Contains(assessment.Flags, "expiring") {
		t.Fatalf("missing expiry flag: %+v", assessment)
	}
	decision := func(token, action, fingerprint string) *httptest.ResponseRecorder {
		return call("POST", "/api/v1/grant-reviews", token, map[string]any{"environment": "prod", "decision": action, "note": "Confirm use of order labels", "grants": []map[string]string{{"id": leafGrant.ID, "fingerprint": fingerprint}}})
	}
	if rr := decision(demo.DemoAuthorToken, "revoke", assessment.Fingerprint); rr.Code != 403 {
		t.Fatalf("author changed grants: %d", rr.Code)
	}
	readResult[map[string]any](t, decision(demo.DemoAdminToken, "remind", assessment.Fingerprint))
	for i := 0; i < 2; i++ {
		if err := rt.Governance.NotifyExpiringGrants(ctx, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
	}
	apps := readResult[struct {
		Items []governance.ApplicationAccess
	}](t, call("GET", "/api/v1/my-apps?env=prod", demo.DemoAdminToken, nil))
	manual, automatic := 0, 0
	for _, application := range apps.Items {
		for _, n := range application.Notices {
			if n.BindingID == leafGrant.ID {
				switch n.Actor {
				case "admin":
					manual++
				case "system":
					automatic++
				}
			}
		}
	}
	if manual != 1 || automatic != 1 {
		t.Fatalf("manual and expiry notices: %d, %d", manual, automatic)
	}
	leafGrant.RateLimitPerMin++
	if err := rt.Store.UpsertBinding(ctx, leafGrant); err != nil {
		t.Fatal(err)
	}
	if rr := decision(demo.DemoAdminToken, "revoke", assessment.Fingerprint); rr.Code != 409 {
		t.Fatalf("stale grant decision: %d %s", rr.Code, rr.Body)
	}
	readResult[map[string]any](t, decision(demo.DemoAdminToken, "revoke", grantFor().Fingerprint))
	if rr := live(); rr.Code != 403 || strings.Contains(rr.Body.String(), "pinned") {
		t.Fatalf("parent with a revoked child grant: %d %s", rr.Code, rr.Body)
	}
}

func checkWorkflowCandidateImpact(t *testing.T, rt *app.App, leaf contract.APIDefinition) {
	t.Helper()
	ctx := context.Background()
	parent, err := rt.Store.GetActiveRelease(ctx, "batch-flow", "prod")
	if err != nil || parent == nil {
		t.Fatalf("published workflow: %+v, %v", parent, err)
	}
	leaf.API.DataSource = "demo-commerce"
	for _, tc := range []struct {
		code, subject string
		change        func(*contract.APIDefinition)
	}{
		{"FIELD_REMOVED", "label", func(d *contract.APIDefinition) {
			d.SQL = "SELECT 'replacement' AS category"
			d.Fields = []contract.FieldDef{{Name: "category", Type: "TEXT", Permission: contract.FieldAllowed}}
		}},
		{"PARAMETER_NOW_REQUIRED", "region", func(d *contract.APIDefinition) {
			d.Params = []params.ParamDef{{Name: "region", Type: "string", Source: "QUERY", Required: true}}
			d.SQL = "SELECT :region AS label"
		}},
	} {
		t.Run(tc.code, func(t *testing.T) {
			def := leaf
			tc.change(&def)
			proposal := readResult[struct{ Candidate store.CandidateRecord }](t, doReq(t, rt.Router, "POST", "/api/v1/candidates", demo.DemoAuthorToken, nil, nil,
				map[string]any{"apiId": def.API.ID, "environment": "prod", "definition": def}))
			c, err := rt.Store.GetCandidate(ctx, proposal.Candidate.ID)
			if err != nil || c == nil {
				t.Fatalf("read proposed child: %+v, %v", c, err)
			}
			var risk governance.CandidateRiskBundle
			if err := json.Unmarshal(c.RiskJSON, &risk); err != nil {
				t.Fatal(err)
			}
			if len(risk.AffectedWorkflows) != 1 {
				t.Fatalf("affected workflows: %+v", risk.AffectedWorkflows)
			}
			w := risk.AffectedWorkflows[0]
			change := governance.WorkflowMappingChange{StepID: "lookup", Code: tc.code, Subject: tc.subject}
			if w.APIID != parent.APIID || w.ReleaseNo != 1 || w.DefinitionHash != parent.DefinitionHash || w.CaseSource != "candidate" || !slices.Contains(w.Changes, change) {
				t.Fatalf("wrong workflow or mapping: %+v", w)
			}
			child := governance.WorkflowDependency{StepID: "lookup", APIID: leaf.API.ID, ReleaseNo: 2, DefinitionHash: c.DefinitionHash}
			if !slices.Contains(w.Acceptance.Dependencies, child) || w.Acceptance.Passed || !slices.ContainsFunc(w.Acceptance.Cases, func(check governance.AcceptanceCaseResult) bool {
				return check.Name == "first draft check" && !check.Passed && check.HTTPPassed != nil && !*check.HTTPPassed &&
					check.MCPPassed != nil && !*check.MCPPassed && strings.Contains(check.Error, "label")
			}) {
				t.Fatalf("expected failed parent field assertions against candidate child: %+v", w.Acceptance)
			}
		})
	}
}

func TestInvocationTrendsUsesEveryFilteredSample(t *testing.T) {
	testWorkbenchStores(t, checkInvocationTrends)
}

func checkInvocationTrends(t *testing.T, rt *app.App) {
	now := time.Now().UTC().Truncate(24 * time.Hour)
	record := func(i int, day int, ms int, env, appID, outcome, code string) {
		t.Helper()
		if err := rt.Store.RecordInvocationsBatch(context.Background(), []store.InvocationRecord{{ID: fmt.Sprintf("trend-%d", i), APIID: "trend-fixture", ConsumerID: appID, Environment: env, ReleaseNo: 1, Channel: "http", Outcome: outcome, ErrorCode: code, DurationMs: ms, CreatedAt: now.AddDate(0, 0, day)}}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 1; i <= 120; i++ {
		record(i, -2, i, "prod", "app", "allow", "")
	}
	record(121, -1, 500, "prod", "app", "denied", "BASTION_FORBIDDEN")
	record(122, -8, 800, "prod", "app", "denied", "BASTION_RATE_LIMITED")
	record(123, -1, 999, "dev", "app", "allow", "")
	record(124, -1, 999, "prod", "other", "allow", "")
	trend := func(days int) store.InvocationTrends {
		t.Helper()
		return readResult[store.InvocationTrends](t, doReq(t, rt.Router, "GET", fmt.Sprintf("/api/v1/invocations/trends?env=prod&days=%d&apiId=trend-fixture&consumerId=app", days), demo.DemoReviewerToken, nil, nil, nil))
	}
	week, month := trend(7), trend(30)
	if len(week.Days) != 7 || week.Total.Calls != 121 || week.Total.Failures != 1 || week.Total.P95 == nil || *week.Total.P95 != 115 || week.Denials["BASTION_FORBIDDEN"] != 1 || week.Days[0].P95 != nil || *week.Days[4].P95 != 114 {
		t.Fatalf("weekly totals, zero days and nearest rank p95: %+v", week)
	}
	if len(month.Days) != 30 || month.Total.Calls != 122 || month.Total.Failures != 2 || month.Denials["BASTION_RATE_LIMITED"] != 1 {
		t.Fatalf("monthly totals: %+v", month)
	}
}

func TestComponentKindsRoundTrip(t *testing.T) {
	testWorkbenchStores(t, func(t *testing.T, rt *app.App) {
		for _, kind := range contract.ComponentKinds() {
			body := contract.ComponentSpec{ID: " TEST." + strings.ToUpper(kind) + " ", Kind: " " + kind + " ", Name: " Demo ", Spec: json.RawMessage("null")}
			rec := readResult[store.ComponentRecord](t, doReq(t, rt.Router, "POST", "/api/v1/components", demo.DemoAdminToken, nil, nil, body))
			if rec.ID != "test."+kind || rec.Kind != kind || rec.Name != "Demo" || string(rec.SpecJSON) != "{}" || rec.CreatedBy == "" {
				t.Fatalf("round trip %s: %+v", kind, rec)
			}
		}
	})
}
