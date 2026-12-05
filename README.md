&nbsp;
<p align="center">
	<a href="https://writefreely.org"><img src="https://writefreely.org/img/writefreely.svg" width="350px" alt="WriteFreely" /></a>
</p>
<hr />
<p align="center">
	<a href="https://github.com/writefreely/writefreely/releases/">
		<img src="https://img.shields.io/github/release/writefreely/writefreely.svg" alt="Latest release" />
	</a>
	<a href="https://github.com/writefreely/writefreely/releases/latest">
		<img src="https://img.shields.io/github/downloads/writefreely/writefreely/total.svg" />
	</a>
	<a href="https://ghcr.io/writefreely/writefreely">
		<img src="https://img.shields.io/badge/docker-%230db7ed.svg?logo=docker&logoColor=white" />
	</a>
	<a href="https://github.com/writefreely/writefreely/actions/workflows/docker-publish.yml">
		<img src="https://github.com/writefreely/writefreely/actions/workflows/docker-publish.yml/badge.svg" alt="Build container image, publish as GitHub-package" />
	</a>
</p>
&nbsp;

## About this fork: comments on posts

This is a fork of [WriteFreely](https://github.com/writefreely/writefreely) 0.17.3. It adds
**comments under blog posts** for signed-in members of the instance. The `home` branch is upstream
plus these changes; everything else is unchanged.

**What members get**

- A comments section under each post. Comments are flat (no replies) and written in Markdown.
- The author of a comment can edit it at any time; it's then marked "edited".
- A comment can be deleted by its author, the post's author, or the instance admin.
- On private or password-protected blogs, only the blog's owner can comment.
- Blog front pages and tag pages show "N comments" under each post.
- There are no notifications, and comments aren't sent over ActivityPub.

**How it works**

- **Code:** almost all of it is in `comments.go` and `templates/include/comments.tmpl`. Small
  hooks connect it to the rest:
  - `routes.go`: the routes
  - `posts.go`: loads comments for the post page
  - `collections.go`: counts comments for post lists
  - `templates.go`, `collection-post.tmpl` and `include/posts.tmpl`: the templates
  - `app.go`: creates the table at startup
- **Database:** one table, `comments`: id, post_id, owner_id, body, created, updated.
  - It's created with `CREATE TABLE IF NOT EXISTS` when the app starts, not as a numbered
    migration. That way upstream's future migrations can't collide with it, and stock WriteFreely
    still runs on the same database (it ignores the table).
  - Both SQLite and MySQL are supported.
- **Routes:** each requires a signed-in session.
  - `POST /api/posts/{id}/comments`: create
  - `POST /api/comments/{id}/edit`: edit
  - `POST /api/comments/{id}/delete`: delete
- **Pages:** these are plain HTML forms that work without JavaScript. Editing uses a
  `<details>` box, and after an action the browser is sent back to the post.
- **Safety:**
  - Comment bodies are rendered with the same Markdown sanitiser as posts.
  - Each form carries a token: an HMAC-SHA256 of the user and the target, keyed with the
    instance's CSRF key.
  - The redirect after an action only goes to a path on the same site.
  - Comments are at most 10,000 characters, and a member can post at most 10 a minute.
- **Tests:** `comments_test.go` covers database access, permissions, tokens, the rate limit and
  input checks. To run them:

  ```bash
  go test -tags "netgo sqlite" -vet=off -run "Comment|SafeReturn" .
  ```

- **Building:** `deploy/` has a Dockerfile that builds an image laid out like
  `algernon/writefreely`. See `deploy/README.md`.

To upgrade, merge the next upstream release tag into `home`. Conflicts, if any, should be limited
to the hook files above.

---

WriteFreely is a clean, minimalist publishing platform made for writers. Start a blog, share knowledge within your organization, or build a community around the shared act of writing.

![Screenshot of the Reader view of a WriteFreely instance, pen.writefree.ly.](https://files.writefreely.org/img/screens/pen-reader.png)

[Try the writing experience](https://write.as/new)

[Find an instance](https://writefreely.org/instances)

## Features

### Made for writing

Built on a plain, auto-saving editor, WriteFreely gives you a distraction-free writing environment. Once published, your words are front and center, and easy to read.

### A connected community

Start writing together, publicly or privately. Connect with other communities, whether running WriteFreely, [Plume](https://joinplu.me/), or other ActivityPub-powered software. And bring members on board from your existing platforms, thanks to our OAuth 2.0 support.

### Intuitive organization

Categorize articles [with hashtags](https://writefreely.org/docs/latest/writer/hashtags), and create static pages from normal posts by [_pinning_ them](https://writefreely.org/docs/latest/writer/static) to your blog. Create draft posts and publish to multiple blogs from one account.

### International

Blog elements are localized in 20+ languages, and WriteFreely includes first-class support for non-Latin and right-to-left (RTL) script languages.

### Private by default

WriteFreely collects minimal data, and never publicizes more than a writer consents to. Writers can seamlessly create multiple blogs from a single account for different pen names or purposes without publicly revealing their association.

<h2><a href="https://write.as/writefreely"><img src="https://writefreely.org/img/writeas-readme.png" height="32px" alt="Write.as" /></a></h2>

The quickest way to deploy WriteFreely is with [Write.as](https://write.as/writefreely), a hosted service from the team behind WriteFreely. You'll get fully-managed installation, backup, upgrades, and maintenance — and directly fund our free software work ❤️

[**Learn more on Write.as**](https://write.as/writefreely).

## Quick start

WriteFreely deploys as a static binary on any platform and architecture that Go supports. Just use our built-in SQLite support, or add a MySQL or MariaDB database, and you'll be up and running!

For common platforms, start with our [pre-built binaries](https://github.com/writefreely/writefreely/releases/) and head over to our [installation guide](https://writefreely.org/start) to get started.

### Packages

You can also find WriteFreely in these package repositories, thanks to our wonderful community!

* [Arch User Repository](https://aur.archlinux.org/packages/writefreely/)
* [Nanos Repository](https://repo.ops.city/v2/packages/eyberg/writefreely/show)

## Documentation

Read our full [documentation on WriteFreely.org](https://writefreely.org/docs) &mdash;️ and help us improve by contributing to the [writefreely/documentation](https://github.com/writefreely/documentation) repo.

## Development

Start hacking on WriteFreely with our [developer setup guide](https://writefreely.org/docs/latest/developer/setup). For Docker support, see our [Docker guide](https://writefreely.org/docs/latest/admin/docker).

## Contributing

We gladly welcome contributions to WriteFreely, whether in the form of [code](https://github.com/writefreely/writefreely/blob/master/CONTRIBUTING.md#contributing-to-writefreely), [bug reports](https://github.com/writefreely/writefreely/issues/new?template=bug_report.md), [feature requests](https://discuss.write.as/c/feedback/feature-requests), [translations](https://poeditor.com/join/project/TIZ6HFRFdE), or [documentation](https://github.com/writefreely/documentation) improvements.

Before contributing anything, please read our [Contributing Guide](https://github.com/writefreely/writefreely/blob/master/CONTRIBUTING.md#contributing-to-writefreely). It describes the correct channels for submitting contributions and any potential requirements.

## License

Copyright © 2018-2026 [Musing Studio LLC](https://musing.studio) and contributing authors. Licensed under the [AGPL](https://github.com/writefreely/writefreely/blob/develop/LICENSE).
