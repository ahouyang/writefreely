package writefreely

import (
	"testing"
	"time"
)

func TestCommentDisplayDateNewYork(t *testing.T) {
	cases := []struct {
		utc  time.Time
		want string
	}{
		{time.Date(2026, 12, 13, 0, 46, 0, 0, time.UTC), "December 12, 2026 at 7:46 PM EST"},
		{time.Date(2026, 7, 4, 16, 5, 0, 0, time.UTC), "July 4, 2026 at 12:05 PM EDT"},
	}
	for _, c := range cases {
		got := CommentView{Comment: Comment{Created: c.utc}}.DisplayDate()
		if got != c.want {
			t.Errorf("DisplayDate(%v) = %q, want %q", c.utc, got, c.want)
		}
	}
	if got := (CommentView{Comment: Comment{Created: cases[0].utc}}).Created8601(); got != "2026-12-13T00:46:00Z" {
		t.Errorf("Created8601 = %q, want UTC RFC 3339", got)
	}
}
