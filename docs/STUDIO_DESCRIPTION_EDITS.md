# Editing descriptions of published videos

Descriptions of videos the app already uploaded are edited through the YouTube
Studio page, in the Studio account (Firefox profile) that holds the channel.
The YouTube API is used only to check, never to write: it needs no scope
beyond the `youtube.readonly` every connection already has.

## Where

- **Console:** Channel wall ▸ a channel ▸ *Published videos* ▸ *Edit description*.
  *Check only* runs every check and saves nothing.
- **Agents (MCP):** `list_published_videos`, `edit_video_description`,
  `edit_video_descriptions` (up to 50 as one batch), `list_video_edits`, `check_studio_channel`.
- **HTTP:** `/api/operations/video-edits` (see the route's header).

## What has to agree before anything is typed

| Check | Source | On mismatch |
|---|---|---|
| Channel | The upload's recorded channel ID, the API (when connected) and Studio's own page config and channel link | `CHANNEL_MISMATCH`, nothing changed |
| Video | Studio's address and its own video link | `VIDEO_NOT_FOUND` / `VIDEO_MISMATCH` |
| Title | The API's current title, else the app's | `TITLE_MISMATCH`; the owner can confirm and retry |
| Signed in | No Google sign-in page | `NOT_SIGNED_IN` |

After Save, Studio is reloaded and channel, video and description are read
again (`VERIFY_FAILED` if any differ), then the API is asked once more.
Every edit keeps its before/after text and each check that passed.

## Choosing the Studio account

By the channel ID Studio showed for that account. Run **Check channel** once
per account (Channel wall or `check_studio_channel`); it opens Studio in that
profile and records the channel. Until then an account is matched by channel
name only when exactly one account has that name.

## How it runs: the console queues, the server works

Changes never run in the browser or in the web app. Sending one video, or
several with *Send all*, creates a **batch** of rows in `studio_edits` and
returns at once; you can keep editing other videos.

The **worker** on the server (`scripts/server_worker.mjs`, the
`video-ops-worker` service on the old laptop) takes turns between pipeline
jobs and Studio edits, so neither queue holds the other up. For edits it:

1. claims the oldest waiting row, plus the rows right after it for the same
   Studio account (up to 10, one browser session, order kept);
2. runs `scripts/python/studio_edit.py`, which takes the Studio desktop lock
   (the same one uploads use), restarts that profile with
   `--remote-debugging-port` on 127.0.0.1, and runs
   `scripts/studio_edit_dom.mjs` (puppeteer-core over WebDriver BiDi);
3. records each row's progress (`note`) and a heartbeat every 20 s. If the
   lock is busy, the rows go back to the queue and are retried after
   `STUDIO_EDIT_BUSY_RETRY_MS`. A row whose worker stopped showing life for
   3 minutes is marked `INTERRUPTED` (check the video before sending again);
4. when the last row of a batch finishes, writes the batch **report**: saved,
   checked, unchanged, failed, and which failures need you.

**Reporting back:** the console polls `?view=status` and shows a notice
wherever you are (and a system notification if you allowed it). Hermes gets
an `edit_batch_finished` event at `VIDEO_AGENT_CALLBACK_URL`; agents can also
poll `list_video_edits` with `batchId`.

The Mac in remote mode forwards everything through `/api/control` to the
server, so this works the same from any computer. The worker must run where
the Studio Firefox profiles are, with access to the desktop that Firefox
uses (the same requirement as Studio uploads).

While the port is open, pages can see the browser is automated
(`navigator.webdriver` is true) and any local program could drive it. That is
why it is open only for the edit. Automating Studio is against YouTube's terms;
the risk is to the channel.

## When Studio changes its page

The elements the editor reads are listed in `scripts/studio_dom_selectors.json`
(lists tried in order). They follow Studio's page as last known and were
tested only against `test/fixtures/fake-studio.mjs`. Run *Check only* on one
video first. A `FIELD_NOT_FOUND` or `CHANNEL_UNKNOWN` failure means a selector
needs updating there; no code change is needed.

Tests: `test/studio-edits.test.mjs` (queue and runner), and
`STUDIO_TEST_FIREFOX=/path/to/firefox node --test test/studio-edit-firefox.test.mjs`
(the full path in real Firefox; it closes every Firefox of the user).

## One-click API connection

*Connect API* (Channel wall) or `connect_youtube_channel` (MCP) returns
Google's consent link. When the Google account has one channel, it connects
as soon as Google returns, with no second "choose channel" step. Google
returns to `YOUTUBE_WEB_OAUTH_REDIRECT_URI` (default
`http://localhost:4455/`), so open the link on a browser that reaches the app
there.
