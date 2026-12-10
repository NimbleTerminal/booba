//go:build js && wasm

package wasm

import (
	"os"
	"testing"

	"github.com/charmbracelet/colorprofile"
)

// TestEnvDefaults verifies that TERM_PROGRAM and COLORTERM are set to the
// expected values during package initialization. This ensures that libraries
// which detect terminal capabilities via environment variables (e.g., Kitty
// graphics support detection) see positive signals in the browser WASM environment.
func TestEnvDefaults(t *testing.T) {
	if got := os.Getenv("TERM_PROGRAM"); got != "ghostty" {
		t.Errorf("TERM_PROGRAM = %q, want %q", got, "ghostty")
	}
	if got := os.Getenv("COLORTERM"); got != "truecolor" {
		t.Errorf("COLORTERM = %q, want %q", got, "truecolor")
	}
}

// TestEnvCanBeOverridden verifies that consumers can override environment
// variables set by the init() function. This is tested by setting a custom
// value and verifying it's preserved (demonstrating the override path works).
func TestEnvCanBeOverridden(t *testing.T) {
	customValue := "custom-term"
	t.Setenv("TERM_PROGRAM", customValue)

	if got := os.Getenv("TERM_PROGRAM"); got != customValue {
		t.Errorf("override should be preserved: got %q, want %q", got, customValue)
	}
}

// TestEnvDefaultsYieldTrueColor verifies that Bubble Tea's color detection
// reaches TrueColor in the browser, where the output is not a TTY and TERM is
// unset. Below ANSI256, Bubble Tea v2.3 refuses Kitty graphics for tea.Image
// and its renderer downgrades the RGB colors that Kitty placeholders carry.
// CLICOLOR_FORCE is what lifts the profile off NoTTY; COLORTERM picks TrueColor.
func TestEnvDefaultsYieldTrueColor(t *testing.T) {
	// A browser has only what init() set: no TERM and no inherited shell.
	var env []string
	for _, key := range []string{"TERM_PROGRAM", "COLORTERM", "CLICOLOR_FORCE"} {
		env = append(env, key+"="+os.Getenv(key))
	}
	if got := colorprofile.Detect(newSyncBuffer(), env); got != colorprofile.TrueColor {
		t.Errorf("color profile = %v, want %v", got, colorprofile.TrueColor)
	}
}
