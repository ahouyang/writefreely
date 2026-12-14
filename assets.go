package writefreely

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"
)

// Static files are served with a week-long immutable Cache-Control (see cacheControl), so a page
// that links a changed script by its plain path keeps getting the old copy from browsers and
// proxies. assetURL adds a short hash of the file's contents ("/js/x.js?v=1a2b3c4d"): the URL
// changes whenever the file does. Hashes are computed once per file per process.
var (
	assetRoot   string // set by InitTemplates: <StaticParentDir>/static
	assetHashes sync.Map
)

func assetURL(p string) string {
	if v, ok := assetHashes.Load(p); ok {
		return "/" + p + v.(string)
	}
	v := ""
	if b, err := os.ReadFile(filepath.Join(assetRoot, filepath.FromSlash(p))); err == nil {
		sum := sha256.Sum256(b)
		v = "?v=" + hex.EncodeToString(sum[:4])
	}
	assetHashes.Store(p, v)
	return "/" + p + v
}
