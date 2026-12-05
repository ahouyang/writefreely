/*
 * Comments on blog posts, for signed-in members (home server fork).
 *
 * Members comment with their WriteFreely account. Comments are flat (no replies), written in
 * Markdown and rendered through the same sanitiser as posts, and stay on this server (they aren't
 * federated). The author of a comment can edit it at any time and delete it; the post's author and
 * instance admins can delete any comment on a post.
 *
 * The comments table is created at startup (ensureCommentsTable) instead of being a numbered step
 * in migrations/, so upstream releases can add their own numbered steps without clashing, and the
 * stock WriteFreely image still runs against the same database (it just ignores the table).
 *
 * Forms work without JavaScript. Each form carries a token (an HMAC of the user and the target,
 * keyed with the instance's CSRF key) because the post page isn't behind the CSRF middleware.
 */

package writefreely

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"html/template"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/writeas/impart"
	"github.com/writeas/web-core/log"
)

const (
	maxCommentLen        = 10000
	commentsPerMinute    = 10
	commentDisplayFormat = "January 2, 2006 at 3:04 PM"
)

type Comment struct {
	ID       int64
	PostID   string
	OwnerID  int64
	Username string
	Body     string
	Created  time.Time
	Updated  sql.NullTime
}

// CommentView is a comment as shown on a post page, for the person viewing it.
type CommentView struct {
	Comment
	HTMLBody  template.HTML
	CanEdit   bool
	CanDelete bool
	Token     string // for this comment's edit/delete forms
}

func (c CommentView) DisplayDate() string { return c.Created.UTC().Format(commentDisplayFormat) + " UTC" }
func (c CommentView) Created8601() string { return c.Created.UTC().Format(time.RFC3339) }
func (c CommentView) Edited() bool        { return c.Updated.Valid }

// ─── Database ────────────────────────────────────────────────────────────────

func ensureCommentsTable(db *datastore) error {
	id := "INTEGER PRIMARY KEY AUTOINCREMENT"
	if db.driverName != driverSQLite {
		id = "INT NOT NULL AUTO_INCREMENT PRIMARY KEY"
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS comments (
		id ` + id + `,
		post_id VARCHAR(16) NOT NULL,
		owner_id INTEGER NOT NULL,
		body TEXT NOT NULL,
		created DATETIME NOT NULL,
		updated DATETIME NULL
	)`); err != nil {
		return err
	}
	if db.driverName == driverSQLite {
		_, err := db.Exec("CREATE INDEX IF NOT EXISTS comments_post_created ON comments (post_id, created)")
		return err
	}
	var n int
	db.QueryRow("SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'comments' AND index_name = 'comments_post_created'").Scan(&n)
	if n == 0 {
		_, err := db.Exec("CREATE INDEX comments_post_created ON comments (post_id, created)")
		return err
	}
	return nil
}

func (db *datastore) GetComments(postID string) ([]Comment, error) {
	rows, err := db.Query(`SELECT c.id, c.post_id, c.owner_id, COALESCE(u.username, ''), c.body, c.created, c.updated
		FROM comments c LEFT JOIN users u ON u.id = c.owner_id
		WHERE c.post_id = ? ORDER BY c.created, c.id`, postID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Comment
	for rows.Next() {
		var c Comment
		if err := rows.Scan(&c.ID, &c.PostID, &c.OwnerID, &c.Username, &c.Body, &c.Created, &c.Updated); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (db *datastore) GetComment(id int64) (*Comment, error) {
	var c Comment
	err := db.QueryRow("SELECT id, post_id, owner_id, body, created, updated FROM comments WHERE id = ?", id).
		Scan(&c.ID, &c.PostID, &c.OwnerID, &c.Body, &c.Created, &c.Updated)
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (db *datastore) CreateComment(postID string, ownerID int64, body string) (int64, error) {
	res, err := db.Exec("INSERT INTO comments (post_id, owner_id, body, created) VALUES (?, ?, ?, ?)",
		postID, ownerID, body, time.Now().UTC())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (db *datastore) UpdateComment(id int64, body string) error {
	_, err := db.Exec("UPDATE comments SET body = ?, updated = ? WHERE id = ?", body, time.Now().UTC(), id)
	return err
}

func (db *datastore) DeleteComment(id int64) error {
	_, err := db.Exec("DELETE FROM comments WHERE id = ?", id)
	return err
}

// CommentCounts returns {post ID: number of comments} for the given posts.
func (db *datastore) CommentCounts(postIDs []string) (map[string]int, error) {
	counts := map[string]int{}
	if len(postIDs) == 0 {
		return counts, nil
	}
	args := make([]interface{}, len(postIDs))
	for i, id := range postIDs {
		args[i] = id
	}
	q := "SELECT post_id, COUNT(*) FROM comments WHERE post_id IN (?" + strings.Repeat(", ?", len(postIDs)-1) + ") GROUP BY post_id"
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		counts[id] = n
	}
	return counts, rows.Err()
}

// ─── Permissions and tokens ──────────────────────────────────────────────────

// commentToken signs (user, target) with the instance CSRF key. target is "post:<id>" or
// "comment:<id>".
func commentToken(app *App, userID int64, target string) string {
	m := hmac.New(sha256.New, app.keys.CSRFKey)
	fmt.Fprintf(m, "comment-form|%d|%s", userID, target)
	return hex.EncodeToString(m.Sum(nil))
}

func validCommentToken(app *App, userID int64, target, token string) bool {
	return hmac.Equal([]byte(commentToken(app, userID, target)), []byte(token))
}

// canDeleteComment: the comment's author, the post's author, or an admin.
func canDeleteComment(u *User, c *Comment, postOwnerID int64) bool {
	return u != nil && (u.ID == c.OwnerID || u.ID == postOwnerID || u.IsAdmin())
}

func canEditComment(u *User, c *Comment) bool {
	return u != nil && u.ID == c.OwnerID
}

// canCommentOn: any signed-in member on posts in public or unlisted blogs; private and
// password-protected blogs only by their owner.
func canCommentOn(u *User, coll *Collection) bool {
	if u == nil || coll == nil {
		return false
	}
	if coll.IsPrivate() || coll.IsProtected() {
		return u.ID == coll.OwnerID
	}
	return true
}

type commentLimiter struct {
	mu    sync.Mutex
	times map[int64][]time.Time
}

var commentRate = &commentLimiter{times: map[int64][]time.Time{}}

func (l *commentLimiter) allow(userID int64, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	recent := l.times[userID][:0]
	for _, t := range l.times[userID] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) >= commentsPerMinute {
		l.times[userID] = recent
		return false
	}
	l.times[userID] = append(recent, now)
	return true
}

// ─── Page data ───────────────────────────────────────────────────────────────

// commentsForPage loads a post's comments for the viewer, with what they may do to each.
func commentsForPage(app *App, u *User, p *PublicPost) []CommentView {
	comments, err := app.db.GetComments(p.ID)
	if err != nil {
		log.Error("Unable to load comments for post %s: %v", p.ID, err)
		return nil
	}
	views := make([]CommentView, 0, len(comments))
	for i := range comments {
		c := &comments[i]
		v := CommentView{
			Comment:   *c,
			HTMLBody:  template.HTML(applyMarkdown([]byte(c.Body), "", app.cfg)),
			CanEdit:   canEditComment(u, c),
			CanDelete: canDeleteComment(u, c, p.OwnerID.Int64),
		}
		if v.Username == "" {
			v.Username = "[deleted user]"
		}
		if u != nil && (v.CanEdit || v.CanDelete) {
			v.Token = commentToken(app, u.ID, "comment:"+strconv.FormatInt(c.ID, 10))
		}
		views = append(views, v)
	}
	return views
}

// attachCommentCounts fills CommentCount for a list of posts (blog front page, tag pages).
func attachCommentCounts(app *App, posts *[]PublicPost) {
	if posts == nil || len(*posts) == 0 {
		return
	}
	ids := make([]string, len(*posts))
	for i, p := range *posts {
		ids[i] = p.ID
	}
	counts, err := app.db.CommentCounts(ids)
	if err != nil {
		log.Error("Unable to count comments: %v", err)
		return
	}
	for i := range *posts {
		(*posts)[i].CommentCount = counts[(*posts)[i].ID]
	}
}

// ─── Handlers ────────────────────────────────────────────────────────────────

// safeReturn keeps redirects on this site: a local path, else the home page.
func safeReturn(path string) string {
	if strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && !strings.ContainsAny(path, "\\\r\n") {
		return path
	}
	return "/"
}

func backTo(r *http.Request, anchor string) error {
	return impart.HTTPError{Status: http.StatusFound, Message: safeReturn(r.FormValue("return")) + anchor}
}

func cleanCommentBody(r *http.Request) (string, error) {
	body := strings.TrimSpace(strings.ReplaceAll(r.FormValue("body"), "\r\n", "\n"))
	if body == "" {
		return "", impart.HTTPError{Status: http.StatusBadRequest, Message: "A comment can't be empty."}
	}
	if len(body) > maxCommentLen {
		return "", impart.HTTPError{Status: http.StatusBadRequest, Message: fmt.Sprintf("A comment can be at most %d characters.", maxCommentLen)}
	}
	return body, nil
}

func handleCreateComment(app *App, u *User, w http.ResponseWriter, r *http.Request) error {
	postID := mux.Vars(r)["post"]
	if !validCommentToken(app, u.ID, "post:"+postID, r.FormValue("token")) {
		return impart.HTTPError{Status: http.StatusForbidden, Message: "This form has expired. Go back, reload the page and try again."}
	}
	var collID sql.NullInt64
	if err := app.db.QueryRow("SELECT collection_id FROM posts WHERE id = ?", postID).Scan(&collID); err != nil || !collID.Valid {
		return ErrPostNotFound
	}
	coll, err := app.db.GetCollectionByID(collID.Int64)
	if err != nil || !canCommentOn(u, coll) {
		return impart.HTTPError{Status: http.StatusForbidden, Message: "You can't comment on this post."}
	}
	body, err := cleanCommentBody(r)
	if err != nil {
		return err
	}
	if !commentRate.allow(u.ID, time.Now()) {
		return impart.HTTPError{Status: http.StatusTooManyRequests, Message: "That's a lot of comments at once. Wait a minute and try again."}
	}
	id, err := app.db.CreateComment(postID, u.ID, body)
	if err != nil {
		log.Error("Unable to save comment: %v", err)
		return impart.HTTPError{Status: http.StatusInternalServerError, Message: "Couldn't save your comment."}
	}
	return backTo(r, fmt.Sprintf("#comment-%d", id))
}

// commentForChange loads the comment in the URL and checks the form's token.
func commentForChange(app *App, u *User, r *http.Request) (*Comment, error) {
	id, err := strconv.ParseInt(mux.Vars(r)["comment"], 10, 64)
	if err != nil {
		return nil, impart.HTTPError{Status: http.StatusNotFound, Message: "Comment not found."}
	}
	if !validCommentToken(app, u.ID, "comment:"+strconv.FormatInt(id, 10), r.FormValue("token")) {
		return nil, impart.HTTPError{Status: http.StatusForbidden, Message: "This form has expired. Go back, reload the page and try again."}
	}
	c, err := app.db.GetComment(id)
	if err != nil {
		return nil, impart.HTTPError{Status: http.StatusNotFound, Message: "Comment not found."}
	}
	return c, nil
}

func handleEditComment(app *App, u *User, w http.ResponseWriter, r *http.Request) error {
	c, err := commentForChange(app, u, r)
	if err != nil {
		return err
	}
	if !canEditComment(u, c) {
		return impart.HTTPError{Status: http.StatusForbidden, Message: "You can only edit your own comments."}
	}
	body, err := cleanCommentBody(r)
	if err != nil {
		return err
	}
	if err := app.db.UpdateComment(c.ID, body); err != nil {
		log.Error("Unable to update comment %d: %v", c.ID, err)
		return impart.HTTPError{Status: http.StatusInternalServerError, Message: "Couldn't save your changes."}
	}
	return backTo(r, fmt.Sprintf("#comment-%d", c.ID))
}

func handleDeleteComment(app *App, u *User, w http.ResponseWriter, r *http.Request) error {
	c, err := commentForChange(app, u, r)
	if err != nil {
		return err
	}
	var postOwner sql.NullInt64
	app.db.QueryRow("SELECT owner_id FROM posts WHERE id = ?", c.PostID).Scan(&postOwner)
	if !canDeleteComment(u, c, postOwner.Int64) {
		return impart.HTTPError{Status: http.StatusForbidden, Message: "You can't delete this comment."}
	}
	if err := app.db.DeleteComment(c.ID); err != nil {
		log.Error("Unable to delete comment %d: %v", c.ID, err)
		return impart.HTTPError{Status: http.StatusInternalServerError, Message: "Couldn't delete the comment."}
	}
	return backTo(r, "#comments")
}
