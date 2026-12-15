//go:build sqlite && !wflib

package writefreely

import (
	"database/sql"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/writeas/impart"
	"github.com/writefreely/writefreely/config"
	"github.com/writefreely/writefreely/key"
)

func anchorForm(t *testing.T, v url.Values) (*CommentAnchor, error) {
	t.Helper()
	r := httptest.NewRequest("POST", "/", strings.NewReader(v.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return commentAnchorFromForm(r)
}

func wantStatus(t *testing.T, err error, status int, what string) {
	t.Helper()
	he, ok := err.(impart.HTTPError)
	if !ok || he.Status != status {
		t.Errorf("%s: want HTTP %d, got %v", what, status, err)
	}
}

func TestAnnotNormalize(t *testing.T) {
	for in, want := range map[string]string{
		"a  b\n\tc": "a b c",
		"  lead":    "lead",
		"trail \n":  "trail ",
		"nbsp here": "nbsp here",
		"":          "",
	} {
		if got := annotNormalize(in); got != want {
			t.Errorf("annotNormalize(%q) = %q, want %q", in, got, want)
		}
	}
	got := annotText("<p>One <em>emph</em>asis&amp;more</p>\n<p>Two<br/>lines</p><ul><li>a</li><li>b</li></ul>")
	if want := " One emphasis&more Two lines a b "; got != want && strings.TrimSpace(got) != strings.TrimSpace(want) {
		t.Errorf("annotText = %q, want %q", got, want)
	}
}

func TestCommentAnchorFromForm(t *testing.T) {
	// No quote: a whole-post comment; other anchor fields are ignored.
	a, err := anchorForm(t, url.Values{"body": {"hi"}})
	if a != nil || err != nil {
		t.Fatalf("no anchor: %+v, %v", a, err)
	}
	a, err = anchorForm(t, url.Values{"anchor_quote": {"  \n "}, "anchor_block": {"junk"}})
	if a != nil || err != nil {
		t.Fatalf("blank quote: %+v, %v", a, err)
	}

	a, err = anchorForm(t, url.Values{
		"anchor_quote":  {" the  lighthouse\nwas dark "},
		"anchor_prefix": {"At night "},
		"anchor_suffix": {", and"},
		"anchor_block":  {"3"},
	})
	if err != nil || a == nil || a.Quote != "the lighthouse was dark" || a.Prefix != "At night " || a.Suffix != ", and" || a.Block != 3 {
		t.Fatalf("anchor: %+v, %v", a, err)
	}
	// Context keeps its edge spaces (collapsed), so it still lines up with the text around the quote.
	a, err = anchorForm(t, url.Values{"anchor_quote": {"dark"}, "anchor_prefix": {"was  "}, "anchor_suffix": {"\n that night"}})
	if err != nil || a.Prefix != "was " || a.Suffix != " that night" {
		t.Fatalf("context spaces: %+v, %v", a, err)
	}

	// Limits.
	_, err = anchorForm(t, url.Values{"anchor_quote": {strings.Repeat("é", maxAnchorQuoteLen)}})
	if err != nil {
		t.Errorf("quote at the limit refused: %v", err)
	}
	_, err = anchorForm(t, url.Values{"anchor_quote": {strings.Repeat("x", maxAnchorQuoteLen+1)}})
	wantStatus(t, err, 400, "quote over the limit")
	_, err = anchorForm(t, url.Values{"anchor_quote": {"q"}, "anchor_prefix": {strings.Repeat("p", maxAnchorContextLen+1)}})
	wantStatus(t, err, 400, "prefix over the limit")
	_, err = anchorForm(t, url.Values{"anchor_quote": {"q"}, "anchor_suffix": {strings.Repeat("s", maxAnchorContextLen+1)}})
	wantStatus(t, err, 400, "suffix over the limit")
	if _, err = anchorForm(t, url.Values{"anchor_quote": {"q"}, "anchor_prefix": {strings.Repeat("ü", maxAnchorContextLen)}}); err != nil {
		t.Errorf("prefix at the limit (multibyte) refused: %v", err)
	}
	for _, b := range []string{"-1", "abc", "100001", "1.5"} {
		_, err = anchorForm(t, url.Values{"anchor_quote": {"q"}, "anchor_block": {b}})
		wantStatus(t, err, 400, "block "+b)
	}
}

func TestCheckAnchorInPost(t *testing.T) {
	cfg := &config.Config{}
	content := "# A heading\n\nThe *lighthouse* was dark\nthat night -- and \"quiet\".\n\n" +
		"- first item\n- second & last\n\nSee #sailing and `code <here>`.\n"
	for quote, ok := range map[string]bool{
		"A heading":                          true,
		"lighthouse was dark that night":     true, // across emphasis and a soft line break
		"that night — and “quiet”":           true, // smart punctuation, as rendered
		"second & last":                      true, // entities decoded
		"See #sailing and code <here>":       true, // hashtag link and code
		"The lighthouse was dark that night": true,
		"the lighthouse":                     false, // case matters
		"was bright":                         false,
		"first item second":                  true,  // whole-text search; the browser keeps quotes in one block
		"*lighthouse*":                       false, // Markdown syntax isn't visible text
		"heading The":                        true,
	} {
		err := checkAnchorInPost(cfg, "blog", content, "", &CommentAnchor{Quote: quote})
		if ok && err != nil {
			t.Errorf("%q: unexpected error %v", quote, err)
		}
		if !ok {
			wantStatus(t, err, 400, quote)
		}
	}
	if err := checkAnchorInPost(cfg, "blog", content, "Yours, *Andy*", &CommentAnchor{Quote: "Yours, Andy"}); err != nil {
		t.Errorf("signature not searched: %v", err)
	}
	if err := checkAnchorInPost(cfg, "blog", content, "", nil); err != nil {
		t.Errorf("whole-post comment: %v", err)
	}
}

func TestAnchoredCommentsStorage(t *testing.T) {
	db := commentsTestDB(t)
	whole, err := db.CreateComment("post1", 3, "whole post")
	if err != nil {
		t.Fatal(err)
	}
	a := &CommentAnchor{Quote: "the lighthouse", Prefix: "At night ", Suffix: " was dark", Block: 2}
	passage, err := db.CreateAnchoredComment("post1", 2, "on a passage", a)
	if err != nil {
		t.Fatal(err)
	}
	cs, err := db.GetComments("post1")
	if err != nil || len(cs) != 2 {
		t.Fatalf("comments: %+v, %v", cs, err)
	}
	if cs[0].ID != whole || cs[0].Anchor != nil || cs[0].QuoteShort() != "" {
		t.Errorf("whole-post comment got an anchor: %+v", cs[0])
	}
	if cs[1].ID != passage || cs[1].Anchor == nil || *cs[1].Anchor != *a {
		t.Errorf("anchor not stored: %+v", cs[1].Anchor)
	}
	// Editing keeps the anchor.
	db.UpdateComment(passage, "edited")
	c, err := db.GetComment(passage)
	if err != nil || c.Anchor == nil || *c.Anchor != *a || c.Body != "edited" {
		t.Errorf("after edit: %+v, %v", c, err)
	}
	if counts, _ := db.CommentCounts([]string{"post1"}); counts["post1"] != 2 {
		t.Errorf("count should include passage comments: %v", counts)
	}

	long := Comment{Anchor: &CommentAnchor{Quote: strings.Repeat("word ", 100)}}
	if q := long.QuoteShort(); len([]rune(q)) > quoteShortLen+1 || !strings.HasSuffix(q, "…") {
		t.Errorf("QuoteShort = %q", q)
	}
}

// A database from before passage comments (the 2026-12-05 table) gets the new columns at startup,
// and its comments stay whole-post comments.
func TestAnchorColumnsAddedToOldTable(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	ds := &datastore{DB: db, driverName: driverSQLite}
	db.Exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)")
	db.Exec("INSERT INTO users VALUES (3, 'reader')")
	if _, err := db.Exec(`CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id VARCHAR(16) NOT NULL,
		owner_id INTEGER NOT NULL, body TEXT NOT NULL, created DATETIME NOT NULL, updated DATETIME NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO comments (post_id, owner_id, body, created) VALUES ('p', 3, 'old', '2026-12-05 10:00:00')"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ { // runs at every start
		if err := ensureCommentsTable(ds); err != nil {
			t.Fatalf("run %d: %v", i+1, err)
		}
	}
	cols, _ := commentColumns(ds)
	for _, c := range []string{"anchor_quote", "anchor_prefix", "anchor_suffix", "anchor_block"} {
		if !cols[c] {
			t.Errorf("column %s missing", c)
		}
	}
	cs, err := ds.GetComments("p")
	if err != nil || len(cs) != 1 || cs[0].Body != "old" || cs[0].Anchor != nil {
		t.Fatalf("old comment: %+v, %v", cs, err)
	}
}

// The create handler end to end: passage comments are validated against the post, whole-post
// comments work as before, and the blog's permissions apply to both.
func TestCreateCommentHandlerAnchors(t *testing.T) {
	db := commentsTestDB(t)
	for _, q := range []string{
		`CREATE TABLE collections (id INTEGER PRIMARY KEY, alias TEXT, title TEXT, description TEXT, style_sheet TEXT,
			script TEXT, post_signature TEXT, format TEXT, owner_id INTEGER, privacy INTEGER, view_count INTEGER)`,
		`CREATE TABLE collectionattributes (collection_id INTEGER, attribute TEXT, value TEXT)`,
		`CREATE TABLE posts (id TEXT PRIMARY KEY, collection_id INTEGER, content TEXT)`,
		`INSERT INTO collections VALUES (1, 'pub', 'Public', '', '', '', 'Signed, *Author*', '', 2, 1, 0)`,
		`INSERT INTO collections VALUES (2, 'priv', 'Private', '', '', '', '', '', 2, 2, 0)`,
		`INSERT INTO posts VALUES ('privpost', 2, 'Secret lighthouse.')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Exec("INSERT INTO posts VALUES ('pubpost', 1, ?)", "The *lighthouse* was dark\nthat night.\n\nSecond paragraph.")
	app := &App{db: db, cfg: &config.Config{}, keys: &key.Keychain{CSRFKey: []byte("0123456789abcdef0123456789abcdef")}}
	saved := commentRate
	commentRate = &commentLimiter{times: map[int64][]time.Time{}}
	t.Cleanup(func() { commentRate = saved })

	post := func(u *User, postID string, v url.Values) error {
		if v.Get("token") == "" {
			v.Set("token", commentToken(app, u.ID, "post:"+postID))
		}
		v.Set("return", "/pub/post")
		r := httptest.NewRequest("POST", "/api/posts/"+postID+"/comments", strings.NewReader(v.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r = mux.SetURLVars(r, map[string]string{"post": postID})
		return handleCreateComment(app, u, httptest.NewRecorder(), r)
	}
	reader, author := &User{ID: 3}, &User{ID: 2}

	// A passage comment, across emphasis and a line break.
	err := post(reader, "pubpost", url.Values{"body": {"Nice"}, "anchor_quote": {"lighthouse was dark that night"},
		"anchor_prefix": {"The "}, "anchor_suffix": {". Second"}, "anchor_block": {"0"}})
	wantStatus(t, err, 302, "passage comment")
	// Back to the passage, not the comment list (no element has this id, so the browser doesn't jump).
	if he, _ := err.(impart.HTTPError); !strings.HasPrefix(he.Message, "/pub/post#passage-comment-") {
		t.Errorf("redirect: %q", he.Message)
	}
	// On the blog's signature, which readers see under the post.
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {"Sig"}, "anchor_quote": {"Signed, Author"}}), 302, "signature passage")
	// A whole-post comment, unchanged: back to it in the list.
	err = post(reader, "pubpost", url.Values{"body": {"Whole"}})
	wantStatus(t, err, 302, "whole-post comment")
	if he, _ := err.(impart.HTTPError); !strings.HasPrefix(he.Message, "/pub/post#comment-") {
		t.Errorf("whole-post redirect: %q", he.Message)
	}

	// Rejected: a quote that isn't in the post, an over-long quote, an empty body, a bad token.
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {"x"}, "anchor_quote": {"the lighthouse was bright"}}), 400, "quote not in post")
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {"x"}, "anchor_quote": {strings.Repeat("a", maxAnchorQuoteLen+1)}}), 400, "long quote")
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {" "}, "anchor_quote": {"Second paragraph."}}), 400, "empty body")
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {"x"}, "anchor_quote": {"Second paragraph."}, "token": {"nope"}}), 403, "bad token")
	// A quote from another post doesn't count.
	wantStatus(t, post(reader, "pubpost", url.Values{"body": {"x"}, "anchor_quote": {"Secret lighthouse."}}), 400, "quote from another post")
	// Private blog: only the owner, passage or not.
	wantStatus(t, post(reader, "privpost", url.Values{"body": {"x"}, "anchor_quote": {"Secret lighthouse."}}), 403, "private blog, member")
	wantStatus(t, post(author, "privpost", url.Values{"body": {"x"}, "anchor_quote": {"Secret lighthouse."}}), 302, "private blog, owner")
	wantStatus(t, post(reader, "nosuch", url.Values{"body": {"x"}}), 404, "missing post")

	cs, _ := db.GetComments("pubpost")
	if len(cs) != 3 {
		t.Fatalf("want 3 stored comments, got %+v", cs)
	}
	if a := cs[0].Anchor; a == nil || a.Quote != "lighthouse was dark that night" || a.Prefix != "The " || a.Suffix != ". Second" || a.Block != 0 {
		t.Errorf("passage anchor: %+v", a)
	}
	if cs[1].Anchor == nil || cs[1].Anchor.Quote != "Signed, Author" {
		t.Errorf("signature anchor: %+v", cs[1].Anchor)
	}
	if cs[2].Anchor != nil || cs[2].Body != "Whole" {
		t.Errorf("whole-post comment: %+v", cs[2])
	}
}
