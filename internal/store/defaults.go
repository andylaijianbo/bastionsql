package store

import "time"

// WriteTicketIDPrefix marks write approval ticket IDs; the executor rejects
// any other value passed as a ticket.
const WriteTicketIDPrefix = "bsql_wtk_"

// Defaults for persisted records that callers may leave unset. Writers in
// governance, the control-plane handlers and sqlstore all apply these, so a
// binding or lock created by any path gets the same values.
const (
	// DefaultBindingRateLimitPerMin applies when a binding or access request
	// does not set a rate limit.
	DefaultBindingRateLimitPerMin = 120
	// MaxRequestedRateLimitPerMin caps the rate a consumer may request;
	// administrators creating bindings directly are not capped.
	MaxRequestedRateLimitPerMin = 10000
	// DefaultEditLockTTL is how long an API edit lock lasts without renewal.
	DefaultEditLockTTL = 5 * time.Minute
)
