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
