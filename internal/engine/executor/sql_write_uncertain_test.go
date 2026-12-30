package executor

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"testing"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func TestIsUncertainWriteError(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"context deadline", context.DeadlineExceeded, true},
		{"context canceled", context.Canceled, true},
		{"bad connection", driver.ErrBadConn, true},
		{"unexpected eof", io.ErrUnexpectedEOF, true},
		{"net timeout", timeoutError{}, true},
		{"pg connection exception", &pgconn.PgError{Code: "08006"}, true},
		{"pg server shutdown", &pgconn.PgError{Code: "57P01"}, true},
		{"pg unique violation", &pgconn.PgError{Code: "23505"}, false},
		{"pg syntax error", &pgconn.PgError{Code: "42601"}, false},
		{"mysql lost connection", &mysql.MySQLError{Number: 2013}, true},
		{"mysql server shutdown", &mysql.MySQLError{Number: 1053}, true},
		{"mysql duplicate entry", &mysql.MySQLError{Number: 1062}, false},
		{"bastion timeout", berr.New(berr.CodeTimeout, "timeout"), true},
		{"bastion validation", berr.New(berr.CodeValidationFailed, "bad input"), false},
		{
			"bastion datasource unavailable with transport cause",
			berr.Internal(berr.CodeDatasourceUnavailable, "Open write transaction", context.DeadlineExceeded),
			false,
		},
		{"bastion sql rejected", berr.New(berr.CodeSQLRejected, "rejected"), false},
		{"bastion execution without cause", berr.New(berr.CodeExecutionFailed, "commit failed"), true},
		{
			"bastion execution with connection cause",
			berr.New(berr.CodeExecutionFailed, "commit failed").WithCause(&pgconn.PgError{Code: "08006"}),
			true,
		},
		{
			"bastion execution with constraint cause",
			berr.New(berr.CodeExecutionFailed, "write failed").WithCause(&pgconn.PgError{Code: "23505"}),
			false,
		},
		{"wrapped pg connection error", fmt.Errorf("commit: %w", &pgconn.PgError{Code: "08003"}), true},
		{"unknown error", errors.New("something odd happened"), true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isUncertainWriteError(tc.err); got != tc.want {
				t.Fatalf("isUncertainWriteError(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}
