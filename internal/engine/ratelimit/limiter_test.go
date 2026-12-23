package ratelimit

import (
	"context"
	"testing"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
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
