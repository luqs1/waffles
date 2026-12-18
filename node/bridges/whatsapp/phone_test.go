package main

import "testing"

func TestNormalisePhone(t *testing.T) {
	ok := map[string]string{
		"+44 7700 900000":   "447700900000",
		"0044 7700-900000":  "447700900000",
		"447700900000":      "447700900000",
		"+1 (415) 555-0100": "14155550100",
		" +971 50 123 4567": "971501234567",
	}
	for in, want := range ok {
		got, err := normalisePhone(in)
		if err != nil || got != want {
			t.Errorf("normalisePhone(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"", "12345", "07700 900000", "+0 7700 900000", "1234567890123456"} {
		if got, err := normalisePhone(in); err == nil {
			t.Errorf("normalisePhone(%q) = %q, want an error", in, got)
		}
	}
}

func TestPairDisplayNameLooksLikeBrowserOS(t *testing.T) {
	t.Setenv("YAP_WA_PAIR_NAME", "")
	n := pairDisplayName()
	if len(n) < 5 || n[len(n)-1] != ')' {
		t.Fatalf("display name %q isn't Browser (OS)", n)
	}
}
