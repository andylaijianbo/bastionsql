package httpcontrol

import (
	"fmt"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
)

// credentialTTL resolves the lifetime requested for a newly minted credential.
// Credentials are never permanent: a request that asks for no expiry gets the
// policy default, and a request beyond the maximum is rejected instead of
// being silently shortened. expiresInSeconds wins over expiresInDays when both
// are supplied.
func credentialTTL(seconds, days int, def, minTTL, maxTTL time.Duration, noun string) (time.Duration, error) {
	if seconds < 0 || days < 0 {
		return 0, berr.New(berr.CodeValidationFailed, "expiresInSeconds and expiresInDays must not be negative")
	}
	ttl := def
	switch {
	case seconds > 0:
		ttl = time.Duration(seconds) * time.Second
	case days > 0:
		ttl = time.Duration(days) * 24 * time.Hour
	}
	if ttl < minTTL {
		return 0, berr.New(berr.CodeValidationFailed, fmt.Sprintf("%s lifetime must be at least %s", noun, ttlLabel(minTTL)))
	}
	if ttl > maxTTL {
		return 0, berr.New(berr.CodeValidationFailed, fmt.Sprintf("%s lifetime must not exceed %s; issue a shorter %s and rotate it", noun, ttlLabel(maxTTL), noun))
	}
	return ttl, nil
}

// ttlLabel renders a policy bound for error messages ("5 minutes", "30 days").
func ttlLabel(d time.Duration) string {
	switch {
	case d >= 24*time.Hour && d%(24*time.Hour) == 0:
		return fmt.Sprintf("%d days", int(d/(24*time.Hour)))
	case d >= time.Minute && d%time.Minute == 0:
		return fmt.Sprintf("%d minutes", int(d/time.Minute))
	default:
		return d.String()
	}
}
