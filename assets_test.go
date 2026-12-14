package writefreely

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAssetURL(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "js"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "js", "a.js"), []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := assetRoot
	assetRoot = dir
	defer func() { assetRoot = old }()

	got := assetURL("js/a.js")
	if !strings.HasPrefix(got, "/js/a.js?v=") || len(got) != len("/js/a.js?v=")+8 {
		t.Fatalf("assetURL = %q", got)
	}
	if again := assetURL("js/a.js"); again != got {
		t.Fatalf("not stable: %q then %q", got, again)
	}
	if missing := assetURL("js/missing.js"); missing != "/js/missing.js" {
		t.Fatalf("missing file: %q", missing)
	}
}
