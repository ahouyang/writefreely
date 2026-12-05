//go:build sqlite && !wflib

package writefreely

import (
	"database/sql"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/writeas/impart"
	"github.com/writefreely/writefreely/key"
)

func commentsTestDB(t *testing.T) *datastore {
	t.Helper()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1) // one connection, so the in-memory DB is shared
	t.Cleanup(func() { db.Close() })
	ds := &datastore{DB: db, driverName: driverSQLite}
	if _, err := db.Exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)"); err != nil {
		t.Fatal(err)
	}
	db.Exec("INSERT INTO users VALUES (1, 'admin'), (2, 'author'), (3, 'reader')")
	if err := ensureCommentsTable(ds); err != nil {
		t.Fatal(err)
	}
	if err := ensureCommentsTable(ds); err != nil { // runs at every start
		t.Fatalf("second run: %v", err)
	}
	return ds
}

func TestCommentsCRUD(t *testing.T) {
	db := commentsTestDB(t)
	a, err := db.CreateComment("post1", 3, "first")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	db.CreateComment("post1", 2, "second")
	db.CreateComment("post2", 3, "elsewhere")

	cs, err := db.GetComments("post1")
	if err != nil {
		t.Fatal(err)
	}
	if len(cs) != 2 || cs[0].Body != "first" || cs[0].Username != "reader" || cs[1].Username != "author" {
		t.Fatalf("unexpected comments: %+v", cs)
	}
	if cs[0].Updated.Valid {
		t.Error("new comment marked as edited")
	}

	if err := db.UpdateComment(a, "first, edited"); err != nil {
		t.Fatal(err)
	}
	c, err := db.GetComment(a)
	if err != nil || c.Body != "first, edited" || !c.Updated.Valid || c.OwnerID != 3 || c.PostID != "post1" {
		t.Fatalf("after edit: %+v, %v", c, err)
	}

	counts, err := db.CommentCounts([]string{"post1", "post2", "post3"})
	if err != nil || counts["post1"] != 2 || counts["post2"] != 1 || counts["post3"] != 0 {
		t.Fatalf("counts: %v, %v", counts, err)
	}
	if counts, err := db.CommentCounts(nil); err != nil || len(counts) != 0 {
		t.Fatalf("empty counts: %v, %v", counts, err)
	}

	db.DeleteComment(a)
	if _, err := db.GetComment(a); err == nil {
		t.Error("deleted comment still there")
	}
	// A deleted user's comments stay, without a name.
	db.Exec("DELETE FROM users WHERE id = 2")
	cs, _ = db.GetComments("post1")
	if len(cs) != 1 || cs[0].Username != "" {
		t.Fatalf("orphaned comment: %+v", cs)
	}
}

func TestCommentPermissions(t *testing.T) {
	admin, author, reader := &User{ID: 1}, &User{ID: 2}, &User{ID: 3}
	c := &Comment{OwnerID: 3}
	const postOwner = 2

	if !canEditComment(reader, c) || canEditComment(author, c) || canEditComment(admin, c) || canEditComment(nil, c) {
		t.Error("only the comment's author may edit it")
	}
	for _, u := range []*User{admin, author, reader} {
		if !canDeleteComment(u, c, postOwner) {
			t.Errorf("user %d should be able to delete", u.ID)
		}
	}
	if canDeleteComment(&User{ID: 4}, c, postOwner) || canDeleteComment(nil, c, postOwner) {
		t.Error("other members can't delete")
	}

	public := &Collection{OwnerID: 2}
	private := &Collection{OwnerID: 2, Visibility: CollPrivate}
	protected := &Collection{OwnerID: 2, Visibility: CollProtected}
	if !canCommentOn(reader, public) || canCommentOn(nil, public) {
		t.Error("public blog: members only")
	}
	if canCommentOn(reader, private) || canCommentOn(reader, protected) || !canCommentOn(author, private) || !canCommentOn(author, protected) {
		t.Error("private/protected blog: owner only")
	}
}

func TestCommentToken(t *testing.T) {
	app := &App{keys: &key.Keychain{CSRFKey: []byte("0123456789abcdef0123456789abcdef")}}
	tok := commentToken(app, 3, "post:abc")
	if !validCommentToken(app, 3, "post:abc", tok) {
		t.Fatal("token doesn't validate")
	}
	if validCommentToken(app, 4, "post:abc", tok) || validCommentToken(app, 3, "post:abd", tok) ||
		validCommentToken(app, 3, "comment:1", commentToken(app, 3, "comment:2")) || validCommentToken(app, 3, "post:abc", "") {
		t.Fatal("token accepted for another user or target")
	}
}

func TestCommentRateLimit(t *testing.T) {
	l := &commentLimiter{times: map[int64][]time.Time{}}
	now := time.Now()
	for i := 0; i < commentsPerMinute; i++ {
		if !l.allow(1, now) {
			t.Fatalf("comment %d refused", i+1)
		}
	}
	if l.allow(1, now) {
		t.Fatal("over the limit allowed")
	}
	if !l.allow(2, now) {
		t.Fatal("limit should be per user")
	}
	if !l.allow(1, now.Add(61*time.Second)) {
		t.Fatal("limit should reset after a minute")
	}
}

func TestSafeReturn(t *testing.T) {
	for in, want := range map[string]string{
		"/blog/my-post":          "/blog/my-post",
		"//evil.example/x":       "/",
		"https://evil.example/x": "/",
		"/\\evil.example":        "/",
		"":                       "/",
		"/a\r\nSet-Cookie: x":    "/",
	} {
		if got := safeReturn(in); got != want {
			t.Errorf("safeReturn(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCommentBodyValidation(t *testing.T) {
	for body, ok := range map[string]bool{
		"  hello  ":                         true,
		"   ":                               false,
		strings.Repeat("x", maxCommentLen):   true,
		strings.Repeat("x", maxCommentLen+1): false,
	} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(url.Values{"body": {body}}.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		got, err := cleanCommentBody(r)
		if (err == nil) != ok {
			t.Errorf("body of %d chars: err = %v", len(body), err)
		}
		if err != nil {
			if he, isHE := err.(impart.HTTPError); !isHE || he.Status != 400 {
				t.Errorf("want a 400, got %v", err)
			}
		} else if got != strings.TrimSpace(body) {
			t.Errorf("not trimmed: %q", got)
		}
	}
}
