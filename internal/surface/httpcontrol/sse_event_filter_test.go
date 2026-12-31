package httpcontrol

import "testing"

// TestSSEFilterHidesCredentialEventsFromViewers covers both spellings of the
// credential-created event: the current consumer.credential_created and the
// pre-2.0 consumer_credential.created that persisted or replayed events may
// still carry.
func TestSSEFilterHidesCredentialEventsFromViewers(t *testing.T) {
	for _, evType := range []string{"consumer.credential_created", "consumer_credential.created", "consumer.credential_revoked"} {
		if canReceiveSSEEvent(evType, false, false, false) {
			t.Errorf("%s reached a viewer without edit rights", evType)
		}
		if !canReceiveSSEEvent(evType, false, true, false) {
			t.Errorf("%s did not reach an editor", evType)
		}
	}
}
