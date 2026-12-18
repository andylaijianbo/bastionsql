package store

import "testing"

func TestPrincipalActiveChecks(t *testing.T) {
	for _, tc := range []struct {
		acc           *AccountRecord
		active, human bool
	}{
		{nil, false, false},
		{&AccountRecord{Status: StatusActive, Kind: KindHuman}, true, true},
		{&AccountRecord{Status: "Active", Kind: "HUMAN"}, true, true},
		{&AccountRecord{Status: StatusActive, Kind: KindService}, true, false},
		{&AccountRecord{Status: StatusDisabled, Kind: KindHuman}, false, false},
	} {
		if got := tc.acc.IsActive(); got != tc.active {
			t.Errorf("%+v IsActive = %v, want %v", tc.acc, got, tc.active)
		}
		if got := tc.acc.IsActiveHuman(); got != tc.human {
			t.Errorf("%+v IsActiveHuman = %v, want %v", tc.acc, got, tc.human)
		}
	}
	var none *ConsumerRecord
	if none.IsActive() || (&ConsumerRecord{Status: StatusDisabled}).IsActive() || !(&ConsumerRecord{Status: StatusActive}).IsActive() {
		t.Fatal("ConsumerRecord.IsActive is wrong")
	}
}
