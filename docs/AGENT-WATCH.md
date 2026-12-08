# Hermes failed-job watcher

`scripts/agent/watch_failed_jobs.mjs` checks the app every 10 minutes for new failed jobs and hands each one to Hermes. Hermes looks into the failure through the VideoOps MCP server (`scripts/mcp/server.mjs`) and retries the job when the failure is transient. Otherwise it reports what the owner needs to do.

The watcher itself spends no tokens. It finds failures over plain HTTP and only starts Hermes when there is a failure it has not handled yet. If Hermes's model provider is out of usage (for example "You've hit your usage limit… try again at 3:42 PM"), the watcher:

1. Records when the usage resets. If the message gives no time, it backs off for 30 min, then doubles the wait each time, up to 6 h.
2. Leaves the job unhandled.
3. Stays quiet until the reset, then gives Hermes that same job first.

## What the agent may and may not do

The server enforces these limits, whatever the prompt says:

- `retry_job` refuses once a job has used all its attempts, and while an upload receipt is still unsettled (sent but never confirmed). Only the console can settle a receipt or allow one more attempt.
- The MCP surface has no settle, delete or approve-past-review tools.

## Install on oldlaptop

1. **Connect Hermes to the MCP server.** Add this to `~/.hermes/config.yaml` for the account that runs Hermes, then restart the gateway:

   ```yaml
   mcp_servers:
     videops:
       command: node
       args: ["/srv/bilibili-uploader/scripts/mcp/server.mjs"]
       env:
         VIDEO_AGENT_BASE_URL: "http://127.0.0.1:4455"
   ```

   Check it with `hermes chat -q "List the videops tools you can call"`. The reply should name `list_work`, `get_job` and `retry_job`.

2. **Check the agent command.** By default the watcher runs `hermes chat -q "<prompt>"`. If your Hermes build uses a different one-shot flag, set it in `config/agent-watch.env` as a JSON array, using `{prompt}` where the prompt goes:

   ```sh
   VIDEO_WATCH_AGENT_CMD=["hermes","chat","-q","{prompt}"]
   ```

3. **Try a dry run.** This prints the prompts it would send and runs nothing:

   ```sh
   cd /srv/bilibili-uploader && node scripts/agent/watch_failed_jobs.mjs --dry-run
   ```

   The first real run would also hand over the failed jobs that already exist (8 right now). To skip that backlog and have Hermes see only new failures, run this once:

   ```sh
   node scripts/agent/watch_failed_jobs.mjs --mark-seen
   ```

   To work through the backlog instead, set `VIDEO_WATCH_MAX_PER_TICK=1` so it goes one job per run.

4. **Turn on the timer.** In the unit, `User=` must be the account that owns `~/.hermes` and its Codex login.

   ```sh
   sudo cp deploy/systemd/video-ops-agent-watch.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now video-ops-agent-watch.timer
   ```

## Day to day

- `node scripts/agent/watch_failed_jobs.mjs --status` shows which jobs were handled and whether the watcher is waiting for usage to reset.
- Each handled job gets a report at `video-work/agent-watch/reports/job-<id>-<time>.md`, containing the prompt and Hermes's four-line verdict (CLASS / ACTION / CAUSE / OWNER).
- If a job fails again after a retry, its `updatedAt` changes, so Hermes sees it as new. Each retry still spends one of the job's attempts, so this cannot loop.
