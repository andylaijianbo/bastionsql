package authn

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
)

func TestMintedTokens(t *testing.T) {
	for _, tc := range []struct {
		tok    Token
		prefix string
		isA    bool
	}{
		{NewAuthorToken(), AuthorTokenPrefix, true},
		{NewConsumerToken(), ConsumerTokenPrefix, false},
	} {
		if !strings.HasPrefix(tc.tok.Raw, tc.prefix) || len(tc.tok.Prefix) != displayPrefixLen || !strings.HasPrefix(tc.tok.Raw, tc.tok.Prefix) {
			t.Fatalf("token %+v does not match prefix %q", tc.tok, tc.prefix)
		}
		if tc.tok.Hash != hash.SHA256Hex([]byte(tc.tok.Raw)) || tc.tok.Hash != HashToken(tc.tok.Raw) {
			t.Fatalf("token hash is not the lookup hash")
		}
		if IsAuthorToken(tc.tok.Raw) != tc.isA || IsConsumerToken(tc.tok.Raw) == tc.isA {
			t.Fatalf("classification wrong for %q", tc.tok.Raw)
		}
	}
	if NewAuthorToken().Raw == NewAuthorToken().Raw {
		t.Fatal("tokens are not random")
	}
}
