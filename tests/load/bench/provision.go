package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	apiID           = "bench-orders"
	apiPath         = "/bench/orders"
	datasourceID    = "bench-pg"
	consumerID      = "bench-consumer"
	rateLimitPerMin = 100_000_000
	pageRows        = 50
)

var orderFields = []string{"id", "order_no", "status", "region", "amount_cents"}

const orderSQL = "SELECT id, order_no, status, region, amount_cents FROM bench_orders WHERE status = :status AND id > :afterId ORDER BY id LIMIT 50"

type control struct {
	base, token, session, csrf string
	hc                         *http.Client
}

func (c *control) do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	switch {
	case c.token != "":
		req.Header.Set("Authorization", "Bearer "+c.token)
	case c.session != "":
		req.AddCookie(&http.Cookie{Name: "bastion_session", Value: c.session})
		req.Header.Set("X-Bastion-CSRF", c.csrf)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return fmt.Errorf("%s %s: %w", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s %s: HTTP %d: %s", method, path, resp.StatusCode, truncate(string(raw), 600))
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("%s %s: decode response: %w", method, path, err)
		}
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n] + "..."
	}
	return s
}

func apiDefinition() map[string]any {
	fields := make([]map[string]any, 0, len(orderFields))
	for _, f := range orderFields {
		typ := "TEXT"
		if f == "id" || f == "amount_cents" {
			typ = "INTEGER"
		}
		fields = append(fields, map[string]any{"name": f, "type": typ, "permission": "Allowed"})
	}
	return map[string]any{
		"api": map[string]any{
			"id": apiID, "name": "Benchmark Orders", "description": "Read-only keyset-free order lookup used by the benchmark harness.",
			"kind": "sql-read", "toolset": "bench", "method": "GET", "path": apiPath, "dataSource": datasourceID,
			"limits": map[string]any{"timeoutMs": 5000, "maxRows": pageRows},
		},
		"sql": orderSQL,
		"params": []map[string]any{
			{"name": "status", "type": "STRING", "source": "QUERY", "required": true},
			{"name": "afterId", "type": "INTEGER", "source": "QUERY", "required": true},
		},
		"fields": fields,
	}
}

// provision signs in as the bootstrap admin of replica r and publishes the
// orders API to prod. It returns the consumer token used by the load phase.
func provision(ctx context.Context, o options, r *replica) (string, error) {
	c := &control{base: r.url(), hc: &http.Client{Timeout: 30 * time.Second}}

	loginBody, _ := json.Marshal(map[string]string{"username": adminUser, "password": adminPassword})
	resp, err := c.hc.Post(c.base+"/auth/login", "application/json", bytes.NewReader(loginBody))
	if err != nil {
		return "", fmt.Errorf("login: %w", err)
	}
	var login struct {
		CSRFToken string `json:"csrfToken"`
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("login: HTTP %d: %s", resp.StatusCode, truncate(string(raw), 300))
	}
	_ = json.Unmarshal(raw, &login)
	for _, ck := range resp.Cookies() {
		if strings.Contains(ck.Name, "session") {
			c.session = ck.Value
		}
	}
	if c.session == "" || login.CSRFToken == "" {
		return "", fmt.Errorf("login: response carried no session cookie or CSRF token")
	}
	c.csrf = login.CSRFToken

	var tok struct {
		Token string `json:"token"`
	}
	if err := c.do(ctx, http.MethodPost, "/api/v1/accounts/"+adminUser+"/tokens", map[string]any{"name": "bench", "expiresInDays": 1}, &tok); err != nil {
		return "", err
	}
	if tok.Token == "" {
		return "", fmt.Errorf("author token response had no token")
	}
	c.token, c.session = tok.Token, ""

	def := apiDefinition()
	cases := []map[string]any{{"name": "paid-orders", "params": map[string]any{"status": "paid", "afterId": 0}, "expectMinRows": 1, "expectFields": orderFields}}
	steps := []struct {
		path string
		body any
		out  any
	}{
		{"/api/v1/datasources", map[string]any{"id": datasourceID, "name": "Benchmark PostgreSQL", "dialect": "postgresql", "environment": "prod", "connectionString": o.pgDSN, "ownerTeam": "bench"}, nil},
		{"/api/v1/apis", map[string]any{"id": apiID, "definition": def, "acceptanceCases": cases}, nil},
	}
	for _, s := range steps {
		if err := c.do(ctx, http.MethodPost, s.path, s.body, s.out); err != nil {
			return "", err
		}
	}
	var proposed struct {
		Candidate struct {
			ID string `json:"id"`
		} `json:"candidate"`
	}
	if err := c.do(ctx, http.MethodPost, "/api/v1/candidates", map[string]any{"apiId": apiID, "environment": "prod", "definition": def, "acceptanceCases": cases}, &proposed); err != nil {
		return "", err
	}
	cand := "/api/v1/candidates/" + proposed.Candidate.ID
	var acc struct {
		Acceptance struct {
			Passed bool   `json:"passed"`
			Error  string `json:"error"`
		} `json:"acceptance"`
	}
	if err := c.do(ctx, http.MethodPost, cand+"/acceptance", map[string]any{}, &acc); err != nil {
		return "", err
	}
	if !acc.Acceptance.Passed {
		return "", fmt.Errorf("candidate acceptance failed: %s", acc.Acceptance.Error)
	}
	var cred struct {
		Token string `json:"token"`
	}
	for _, s := range []struct {
		path string
		body any
		out  any
	}{
		{cand + "/approve", map[string]any{"comment": "benchmark provisioning"}, nil},
		{cand + "/activate", map[string]any{}, nil},
		{"/api/v1/consumers", map[string]any{"id": consumerID, "name": "Benchmark consumer", "kind": "agent", "team": "bench"}, nil},
		{"/api/v1/consumers/" + consumerID + "/credentials", map[string]any{"name": "bench", "expiresInDays": 1}, &cred},
		{"/api/v1/bindings", map[string]any{"consumerId": consumerID, "apiId": apiID, "environment": "prod", "rateLimitPerMin": rateLimitPerMin}, nil},
	} {
		if err := c.do(ctx, http.MethodPost, s.path, s.body, s.out); err != nil {
			return "", err
		}
	}
	if cred.Token == "" {
		return "", fmt.Errorf("consumer credential response had no token")
	}
	return cred.Token, nil
}
