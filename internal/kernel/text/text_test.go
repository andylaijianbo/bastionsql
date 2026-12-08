package text

import (
	"reflect"
	"testing"
)

func TestFirstNonEmpty(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want string
	}{
		{"first value", []string{"a", "b"}, "a"},
		{"skips blank", []string{"  ", "", "b"}, "b"},
		{"trims value", []string{"  a  ", "b"}, "a"},
		{"all blank", []string{" ", ""}, ""},
		{"none", nil, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := FirstNonEmpty(tc.in...); got != tc.want {
				t.Fatalf("FirstNonEmpty(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestSplitCSV(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want []string
	}{
		{"blank", "  ", nil},
		{"single", "a", []string{"a"}},
		{"trims parts", " a , b ,c ", []string{"a", "b", "c"}},
		{"drops empty parts", "a,,b,", []string{"a", "b"}},
		{"only separators", ", ,", []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SplitCSV(tc.in)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("SplitCSV(%q) = %#v, want %#v", tc.in, got, tc.want)
			}
		})
	}
}
