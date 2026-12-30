package ratelimit

import (
	"context"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

func TestLimiterQuotaAndIsolation(t *testing.T) {
	ctx := context.Background()
	lim := NewLimiter(nil)

	if err := lim.Allow(ctx, "scope-unlimited", 0); err != nil {
		t.Fatalf("expected limit<=0 to allow: %v", err)
	}
	for i := 0; i < 3; i++ {
		if err := lim.Allow(ctx, "scope-a", 3); err != nil {
			t.Fatalf("call %d within quota failed: %v", i+1, err)
		}
	}
	err := lim.Allow(ctx, "scope-a", 3)
	if err == nil {
		t.Fatalf("expected 4th call to be rate limited")
	}
	if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeRateLimited || !be.Retryable {
		t.Fatalf("unexpected error: %v", err)
	}
	if err := lim.Allow(ctx, "scope-b", 3); err != nil {
		t.Fatalf("expected independent scope-b to be allowed: %v", err)
	}
}

func TestAllowWithInfoQuotaHeaders(t *testing.T) {
	ctx := context.Background()
	lim := NewLimiter(nil)
	q1, err := lim.AllowWithInfo(ctx, "quota-scope", 2)
	if err != nil || q1.Limit != 2 || q1.Remaining != 1 || q1.ResetUnix <= 0 {
		t.Fatalf("unexpected first quota: %+v err=%v", q1, err)
	}
	q2, err := lim.AllowWithInfo(ctx, "quota-scope", 2)
	if err != nil || q2.Remaining != 0 {
		t.Fatalf("unexpected second quota: %+v err=%v", q2, err)
	}
	q3, err := lim.AllowWithInfo(ctx, "quota-scope", 2)
	if err == nil || q3.Remaining != 0 {
		t.Fatalf("expected 3rd call rate limited, got %+v err=%v", q3, err)
	}
}

func TestAllowWithWindowsDailyQuota(t *testing.T) {
	lim := NewLimiter(nil)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		if _, err := lim.AllowWithWindows(ctx, "windows-a", 0, 2, 0); err != nil {
			t.Fatalf("call %d within daily quota failed: %v", i+1, err)
		}
	}
	_, err := lim.AllowWithWindows(ctx, "windows-a", 0, 2, 0)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeRateLimited || be.Details["window"] != "day" || be.Details["retryAfterSec"] == nil {
		t.Fatalf("expected a daily quota error, got %v", err)
	}
}

func TestCheckBudgets(t *testing.T) {
	lim := NewLimiter(nil)
	ctx := context.Background()
	if err := lim.CheckBudgets(ctx, "bind-1", 3, 100, 5, 1000, 1000); err != nil {
		t.Fatalf("first budget check failed: %v", err)
	}
	err := lim.CheckBudgets(ctx, "bind-1", 3, 100, 5, 1000, 1000)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeRateLimited || be.Details["budget"] != "rows" || be.Details["window"] != "day" {
		t.Fatalf("expected a daily row budget error, got %v", err)
	}
	if err := lim.CheckBudgets(ctx, "bind-2", 0, 2000, 0, 0, 1500); err == nil {
		t.Fatal("expected a byte budget error")
	}
	if err := lim.CheckBudgets(ctx, "bind-3", 999999, 999999, 0, 0, 0); err != nil {
		t.Fatalf("disabled budgets must not reject: %v", err)
	}
}

func TestPrecheckBudgetsMemory(t *testing.T) {
	lim := NewLimiter(nil)
	ctx := context.Background()

	// Empty binding and empty counter pass.
	if err := lim.PrecheckBudgets(ctx, "", 1, 1, 1); err != nil {
		t.Fatalf("empty bindingID must pass: %v", err)
	}
	if err := lim.PrecheckBudgets(ctx, "pre-1", 5, 10, 100); err != nil {
		t.Fatalf("empty counter must pass: %v", err)
	}

	// Below limit passes.
	if err := lim.CheckBudgets(ctx, "pre-1", 4, 50, 5, 10, 100); err != nil {
		t.Fatalf("under-budget check failed: %v", err)
	}
	if err := lim.PrecheckBudgets(ctx, "pre-1", 5, 10, 100); err != nil {
		t.Fatalf("used < limit must pass precheck: %v", err)
	}

	// At limit (used == limit) rejects before execution without mutating counter.
	if err := lim.CheckBudgets(ctx, "pre-1", 1, 0, 5, 10, 100); err != nil {
		t.Fatalf("exact-limit check should succeed: %v", err)
	}
	err := lim.PrecheckBudgets(ctx, "pre-1", 5, 10, 100)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeRateLimited || be.HTTPStatus != 429 ||
		be.Details["window"] != "day" || be.Details["budget"] != "rows" ||
		be.Details["used"] != int64(5) || be.Details["limit"] != int64(5) ||
		be.Details["retryAfterSec"] == nil {
		t.Fatalf("expected 429 daily row budget precheck error, got %v (details=%+v)", err, be)
	}
	// Read-only: counter must stay at 5.
	got, gErr := lim.counter.Get(ctx, "budget:pre-1:day:rows", 86_400)
	if gErr != nil || got != 5 {
		t.Fatalf("expected read-only Get=5, got %d err=%v", got, gErr)
	}

	// Monthly row budget exhaustion.
	if err := lim.PrecheckBudgets(ctx, "pre-1", 0, 5, 0); err == nil {
		t.Fatal("expected monthly row budget precheck error")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Details["window"] != "month" || be.Details["budget"] != "rows" {
		t.Fatalf("unexpected monthly error: %v", err)
	}

	// Daily byte budget exhaustion.
	if err := lim.PrecheckBudgets(ctx, "pre-1", 0, 0, 50); err == nil {
		t.Fatal("expected daily byte budget precheck error")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Details["window"] != "day" || be.Details["budget"] != "bytes" {
		t.Fatalf("unexpected byte error: %v", err)
	}
}
