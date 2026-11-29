# Flowboard

**Jira tickets → pull requests, with Claude agents, on your own machine.**

Flowboard is a local board for your Jira tickets. Drag a card through **Brainstorm → Plan → Build →
Review → Testing** and a Claude agent does each stage: it reads the ticket and your code, writes a plan,
implements it in a separate git worktree, reviews it, tests it, and prepares a draft pull request. You choose
the model, effort and Claude Code skills per stage, read and edit every stage's output before moving
on, and stay in control of anything that leaves your machine.

- Runs entirely on your computer; the server only listens on `127.0.0.1`. Nothing is deployed.
- Uses **your own** Jira, GitHub and Claude accounts. No Flowboard account, no shared backend.
- Optional: YOLO mode (stages advance automatically), a Telegram bot to chat with your board from
  your phone, and agents that ask you questions while they work.

## Contents

[Requirements](#requirements) · [Install and run](#install-and-run) · [First-time setup](#first-time-setup) ·
[Your first ticket](#your-first-ticket) · [Features](#features) · [Your Claude account](#your-claude-account) ·
[Configuration](#configuration) · [Safety](#safety-model) · [Troubleshooting](#troubleshooting) ·
[Updating and uninstalling](#updating-and-uninstalling) · [Development](#development) · [License](#license)

## Requirements

| What | Why | How to get it |
|---|---|---|
| **Node.js 22 or newer** | Runs Flowboard | `brew install node`, or the LTS installer from [nodejs.org](https://nodejs.org) |
| **git** | Worktrees and branches per ticket | Comes with macOS (`xcode-select --install`), or [git-scm.com](https://git-scm.com) |
| **GitHub CLI (`gh`)** | Pushing branches and opening draft PRs | `brew install gh`, or [cli.github.com](https://cli.github.com). You sign in from Flowboard |
| **Jira Cloud** account | Your tickets | You create an API token during setup |
| **Claude access** | The agents | An [Anthropic API key](https://console.anthropic.com/settings/keys), **or** [Claude Code](https://claude.com/claude-code) installed and signed in on this machine (`claude`, then `/login`). See [Your Claude account](#your-claude-account) |
| Telegram (optional) | Chat with Flowboard from your phone | The Telegram app |

Flowboard is developed and tested on **macOS**. Linux should work; Windows is untested.

## Install and run

```bash
git clone https://github.com/<owner>/flowboard.git
cd flowboard
npm install
npm run build
npm start
```

Open **http://127.0.0.1:4317**. To stop Flowboard, press `Ctrl+C` in the terminal.

> **`npm start` vs `npm run dev`:** use `npm start` for everyday work. `npm run dev`
> (http://127.0.0.1:5173) is for changing Flowboard's own code: it reloads on every file save, and a
> server reload interrupts running agents (they resume automatically, but repeat a step).

## First-time setup

Open the **Settings** tab. The **Connections** panel at the top turns green as each part is ready.

1. **Jira Cloud.** Enter your site (`yourco`, `yourco.atlassian.net`, or any Jira URL) and your
   Atlassian email. Click **Create API token ↗**, create a token named "Flowboard" in the Atlassian tab
   that opens, copy it, then click **Paste** → **Connect**. Flowboard checks the token with Jira before
   saving it. The JQL below it decides which tickets appear (default: open tickets assigned to you).
2. **GitHub.** Click **Sign in with GitHub**, copy the code shown, click **Open GitHub ↗** and approve.
   (Or **Use Terminal instead** to run `gh auth login` in a Terminal window.) Only needed to open PRs.
3. **Claude.** Paste an Anthropic API key, **or** leave it empty to use this machine's Claude Code
   sign-in. The Connections panel shows which one is in use.
4. **Repositories.** For each Jira project, pick its local git checkout from the list of folders next to
   Flowboard (or choose **Other path…**), e.g. `PROJ` → `~/code/proj`. Then click **Save settings**.
5. **Telegram (optional).** See [Telegram](#telegram).

## Your first ticket

1. Go to **Board** and click **Refresh**. Your tickets appear in **To Do**.
2. For a cheap first try, click the model under the **Brainstorm** column title and pick **Haiku 5.5**
   with effort **low**.
3. **Drag a small ticket into Brainstorm.** The card shows *Running*; click it and open **Activity** to
   watch the agent read your code. It usually takes a minute or two.
4. Read the output. Edit it, or type a follow-up ("make it shorter"), then drag the card to **Plan**.
5. Drag to **Build**. The agent works in `.flowboard/worktrees/<KEY>` on its own branch; your checkout
   is never touched.
6. Drag to **Review** and read the PR description.
7. Drag to **Testing**. When the tests pass, click **Push & open draft PR**. This is the only step that
   sends anything to GitHub. (You can also open the PR straight from Review.)

If a stage fails, the card drawer shows why. See [Troubleshooting](#troubleshooting).

## Features

### Stages

| Stage | Default model | Can edit code? | Output |
|---|---|---|---|
| Brainstorm | Sonnet 5.5 | No: read-only | Understanding, open questions, approaches, recommendation |
| Plan | Sonnet 5.5 | No: read-only | Step-by-step implementation plan |
| Build | Sonnet 5.5 | Yes: in a git worktree | Commits on the ticket branch + build report |
| Review | Sonnet 5.5 | Yes: small fixes | PR title + description |
| Testing | Sonnet 5.5 | No: tests the running app, can't commit | Test report: passed or failed |

- **Dragging a card into a stage starts it.** The card shows live status; click it for details.
- **Each stage gets the whole ticket**, fetched fresh from Jira (description, comments, custom fields
  such as acceptance criteria, subtasks, linked issues), **plus the outputs of earlier stages**. Edit
  an output in the card drawer and the next stage reads your version.
- **Ticket tab.** The card drawer shows everything from Jira, including attached images inline.
- **Ticket images** (mockups, screenshots) reach the agents too: Brainstorm and Plan see them in their
  first message; Build, Review and Testing get them as files to open when needed. Change this per stage in the
  **Stages** tab. Up to 8 PNG, JPEG, GIF or WebP images under ~3.7 MB are shown directly.
- **Follow-ups.** When a stage finishes, ask for changes from the drawer; the agent continues the same
  session and replaces the output. Ask a question instead (or for something that stage can't do, like
  pushing) and it just answers in **Activity**: the output and its status stay as they were.
- **Build** creates branch `<prefix><KEY>-<summary-slug>` from your base branch (auto-detected from
  `origin`) in a worktree. Anything left uncommitted is committed at the end, with a message Claude
  writes from the changes (the ticket title if that fails).
- **Review** diffs the branch against the base, fixes small issues and writes the PR description.
  **Push & open draft PR** pushes the branch and runs `gh pr create --draft`.
- **⬆ Push to PR.** Once the PR is open, this button in the card drawer pushes new commits to it, for
  example a Build follow-up's fix or an amended commit message. It shows what it will push first.
  After an amend or rebase it lists the commits it replaces on GitHub and force-pushes with a lease,
  so it fails instead of overwriting anything pushed since you looked. Agents still never push.
  In Telegram, stage messages get a **⬆ Push to PR** button while the PR is open.
- **Changing a commit message.** Ask any stage's chat, Testing included ("make the commit message
  describe the fix"). The agent rewords the branch's last commit and nothing else: the code and any
  uncommitted changes stay out of it. Then click **⬆ Push to PR**.
- **Testing** is a QA pass on the running app, not unit tests (Build runs those). The agent follows
  your testing skills and instructions, for example a skill that drives **Maestro** on an emulator or a
  real device, or **Playwright** in a browser, and tests each acceptance criterion the way a user would.
  Pick the skill for the Testing column (its header, or the **Stages** tab); add test steps for one
  ticket under the card's **Extra instructions**. With no skill, it works out how to run the app and
  uses what's on your machine.
  - It doesn't fix anything: committing is blocked. The flows, scripts, screenshots and recordings it
    makes go in `.flowboard/runs/<KEY>/testing-files/`, outside your repo, so they stay out of the PR.
  - The card shows **✓ Tests passed** or **✕ Tests failed** with the reason; the test report lists each
    test case. When tests fail, nothing else happens: fix it with a Build follow-up, then re-run Testing.
  - When tests pass, **Push & open draft PR** appears on Testing too. If the ticket skipped Review,
    Claude writes the PR description from the ticket and the diff (with Review's model) before pushing.
  - If it can't test at all (no emulator running, a login it doesn't have), it says what's missing
    instead of failing.
- **Reset card** removes the worktree and stage outputs (the git branch is kept).
- **After the PR is merged** (checked every 5 minutes and on Refresh), Flowboard removes the worktree
  and local branch and moves the card to **Done**, unless that could lose work (uncommitted changes, or
  commits that aren't in the PR). It never deletes anything on GitHub. Turn it off in
  **Settings → Repositories**, or use **🧹 Clean up** on the card.
- **Reopened tickets.** Drag the card from **Done** back into a stage (or re-run one). If its PR was
  merged or closed, the card lets go of that PR (the stage log keeps the link), Build starts a fresh
  worktree from the latest base branch, and you can open a new PR after Review or Testing. Start from Brainstorm
  or Plan so the agents work on why it was reopened rather than the old plan.

Agents run through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) (Claude Code as a
library), so your Claude Code setup applies: `CLAUDE.md` files, skills in `~/.claude/skills` and the
repo's `.claude/skills`, and installed plugins.

### Choosing models and skills

Three levels, each overriding the one before:

1. **Team defaults** in [`stages.config.json`](stages.config.json) (committed): model, effort, skills,
   tool access, images and instructions per stage.
2. **Your defaults**: click the model under a column title to change that stage for every card, or use
   the **Stages** tab to also edit the instructions. Saved in `.flowboard/stages.local.json`;
   **Reset to default** returns to the team defaults.
3. **Per card**: in the card drawer, pick a stage tab and expand **Stage settings for this card**.

Skills come from `~/.claude/skills`, each mapped repo's `.claude/skills`, and installed Claude Code
plugins (listed as `plugin:skill`, e.g. `my-plugin:brainstorm`). You can also type any skill name.

### ❓ Agents asking you questions

When an agent needs a decision it can't safely assume, it asks (Claude Code's AskUserQuestion tool,
which skills also use) and **waits**. The card and the Agents bar show **❓ Waiting for you**; answer
with an option, your own words, or **🤷 Let the agent decide**, from the card drawer, the agent popup
or Telegram. Messaging a waiting agent also counts as the answer. In Telegram, **tap a button** to
answer; to answer in your own words, *reply* to the question message (a separate message goes to the
chat assistant, not the agent). Turn it off in the **Stages** tab;
agents then make an assumption and list their questions at the end of the stage.

### ⚡ YOLO mode

Turn on **⚡ YOLO** in the top bar (default for all tickets) or per card in its drawer. A YOLO ticket you
drag into a stage runs **Brainstorm → Plan → Build → Review → Testing** on its own. Each stage ends with
a status line (`READY`, `NEEDS_INPUT`, `TESTS_FAILING`, `APPROVED`, `CHANGES_REQUESTED`, `PASSED`,
`FAILED`) and the pipeline reacts to it. It stops for you when:

- a stage fails, or you stop it
- an agent needs your input (answer with a follow-up and YOLO continues)
- Build's tests still fail after one automatic retry
- Review still requests changes after the allowed Build ↔ Review fix rounds (default 2)
- Testing finds a failure (no retry, no automatic fix: the card shows the failure and waits)
- the ticket's estimated cost passes your cap (optional)

It always stops before pushing: **Push & open draft PR** stays a click. By default one YOLO ticket runs
at a time; others wait in a queue. Options are at the top of the **Stages** tab.

### Watching and steering agents

The **Agents** bar at the bottom of the board (drag its top edge to resize) lists every running or
paused agent. Click one to:

- **Send a message** (⌘↵): the agent reads it after its current step and adjusts.
- **Pause** / **Resume**: stop the current step but keep the session and its context.
- **Stop**: end the run; work done so far stays in the worktree.

Replies to your [Telegram](#telegram) messages appear here too, as **Telegram · Chat reply** tiles,
while they work and for 20 seconds after. Click one to see what it did (e.g.
`move_ticket(ticket: 890, to: plan)`) or **Stop** it before it replies.

### System panel

To the right of the Agents bar, the **System** panel shows how hard your computer is working. Drag
its left edge to resize it (the Agents bar gets the rest; double-click the edge to reset):

- **Narrow:** numbers only. CPU, memory, GPU, network, swap, agents, free disk space, uptime and power.
- **Wide:** a graph for each, over the last 5 minutes, 15 minutes or 1 hour. Hover a graph (or focus
  it and use the arrow keys) to read any moment. There are also per-core bars, disk bars, and whether
  macOS is slowing the CPU because of heat.
- **Agents · CPU** and **Agents · memory** draw one line per running agent, such as `GET-953 Build`.
  Each line counts the agent plus everything it starts (builds, tests, git), so you can see which
  ticket is using the machine. 100% CPU means one core fully busy.

Memory matches Activity Monitor's *Memory Used*: apps, wired and compressed memory. A warning
appears only when macOS reports memory pressure. Readings are taken every 2 seconds and the last
hour is kept in memory, so the graphs start empty after Flowboard restarts. GPU, network, swap,
power and heat readings are macOS only. Elsewhere those show a dash.

### Telegram

Chat with your board from your phone. In **Settings → Telegram**:

1. Create your own bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and paste its token.
2. Click **Open @yourbot and pair** and press **Start** in Telegram (or send it the 6-digit code).
   From then on the bot only answers **your** chat; everyone else is ignored.

Then ask in plain language ("what are my todo tasks?", "drag 890 to brainstorm", "show me running
agents", "tell 890 to skip the docs") or use commands: `/todo /agents /board /move 890 plan /ticket 890
/pause 890 /resume 890 /stop 890 /usage /new`. Plain-language messages are handled by a small agent
(Haiku 5.5, with Flowboard's actions as its only tools; no files or shell), so each uses a little of your
Claude access and shows in the **Agents** bar while it answers; commands use none. Stopping an agent, opening a PR and
pushing to it ("push 938's new commits") always ask you to confirm with buttons.

Notifications (each can be turned off): a stage finished (with **▶ Move to next stage**, and after
Build also **🧪 Test before Review**, which moves the ticket straight to Testing), an agent asks
a question (tap an option or reply), a stage failed, YOLO stopped or finished, a PR was merged, plan
usage passed 80%. **Reply to any of these** to talk to that ticket's agent.

The round Telegram button in the bottom-right corner of the dashboard opens the chat history.
Telegram doesn't let bots read past messages, so Flowboard records the conversation itself from the
moment you connect (last 2,000 messages in `.flowboard/telegram-history.jsonl`).

The bot only works while Flowboard is running **and the computer is awake**: a sleeping Mac can't receive
messages, so taps show "loading" and nothing happens. On a Mac, turn on **Settings → Sleep → Keep this
Mac awake while Flowboard runs** (the screen still turns off and locks; closing the lid still sleeps).

Messages pass through Telegram's servers; turn off
**Include output snippets** to send only ticket keys, titles and statuses.

### Usage

The top bar shows your **Claude plan limits** (5-hour and weekly windows, with reset times) and
Flowboard's estimated spend today. Click it for runs, tokens and cost per model over the last 7 days.
Plan limits cover everything on your Claude account; they update after every agent run, or click
**Refresh** (one tiny Haiku request). With an API key, only Flowboard's spend is shown.

## Your Claude account

Flowboard has no Claude login of its own and never reads or stores Claude credentials. Everyone runs
it with **their own** Claude access, in one of two ways:

- **Anthropic API key**: paste it in **Settings → Claude** (or set `ANTHROPIC_API_KEY` in `.env`). Runs
  are billed per use to your Anthropic Console account, which needs credits.
- **Claude Code sign-in**: with no key set, the Claude Agent SDK uses whatever Claude Code is signed in
  with on that machine, and runs count toward that account's plan limits. Using a Claude subscription
  through the Agent SDK is subject to Anthropic's terms; check them for your situation.

Dollar amounts on cards are estimates at API prices. Stage defaults use Sonnet 5.5 to keep usage
moderate; switch heavy stages to Opus 5.5 or Fable 5.2 in the **Stages** tab. If you hit a limit, the
stage fails with a message and you can re-run it later or on a smaller model.

## Configuration

Everything can be set from the dashboard. Flowboard keeps its local state in `.flowboard/` (ignored by
git; never share or zip this folder):

| File | Contents |
|---|---|
| `settings.json` | Jira site, email and token; API key; Telegram bot token; repositories (readable only by you) |
| `state.json` | Cards and stage runs |
| `stages.local.json` | Your stage defaults from the Stages tab |
| `runs/<KEY>/` | Stage outputs, activity logs, downloaded ticket images, Testing's test files |
| `worktrees/<KEY>/` | Git worktrees for Build, Review and Testing |
| `usage.json`, `telegram.json`, `telegram-history.jsonl` | Usage stats, Telegram reply routing and chat history |

Optional environment variables, in your shell or a `.env` file next to `package.json` (see
[`.env.example`](.env.example)). Values saved in the dashboard take precedence.

| Variable | Default | Purpose |
|---|---|---|
| `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | | Jira connection, instead of the Settings page |
| `JIRA_JQL` | open tickets assigned to you | Which tickets appear |
| `ANTHROPIC_API_KEY` | | Claude API key, instead of the Settings page |
| `FLOWBOARD_PORT` | `4317` | Port for the server (and the API in `npm run dev`) |
| `FLOWBOARD_DATA_DIR` | `.flowboard` | Where local state is kept |
| `FLOWBOARD_DEBUG` | | Set to `1` to log each agent's tools and skills |

npm scripts:

| Command | What it does |
|---|---|
| `npm start` | Runs Flowboard at http://127.0.0.1:4317 (run `npm run build` first) |
| `npm run build` | Builds the web UI |
| `npm run dev` | Development mode with auto-reload (UI at http://127.0.0.1:5173) |
| `npm run typecheck` | Type-checks server and UI |

## Safety model

- The server binds to `127.0.0.1` only and rejects browser requests from other origins. Tokens are
  never sent to the browser.
- **Read-only stages** can read files and run read-only shell commands (`git log/diff/show`, `ls`,
  `cat`, `grep`, `find`…). Edits and other commands are denied.
- **Edit stages** may only change files inside the ticket's worktree. `git push`, `gh`, `sudo`,
  `git remote`, `git worktree`, `rm -rf /` and similar are blocked. Pushing happens only when you click
  **Push & open draft PR**, and PRs are always drafts.
- Agents can still run other shell commands in the worktree (tests, builds, package installs), as
  Claude Code would. Only map repositories whose code you are comfortable running.

## Troubleshooting

| Problem | Fix |
|---|---|
| **"Connect Jira to load your tickets"** or a 401 error | Check the site, email and token in **Settings → Jira Cloud**; click **Change token** to paste a new one |
| **Jira 403: your organization may block API tokens** | Ask your Jira admin to allow API tokens for your account |
| **To Do is empty** | The default JQL shows open tickets assigned to you. Edit it in **Settings → Jira Cloud**, save, then **Refresh** |
| **"No git repository is mapped for project X"** | Map project X to its checkout in **Settings → Repositories** and save. The folder must be a git repo |
| **A stage says "Not signed in to Claude"** | Add an API key in **Settings → Claude**, or run `claude` and `/login` |
| **"Usage limit reached"** | Wait for the limit to reset (see the usage bar), or switch the stage to Haiku or lower effort |
| **"Billing problem: the API key has no credits"** | Add credits in the Anthropic Console, or remove the key to use your Claude Code sign-in |
| **"This model isn't available to your account"** | Pick another model for that stage |
| **Push & open draft PR fails** | Sign in under **Settings → GitHub**, and check `git push` works from that repo |
| **The board stops updating / "Reconnecting to Flowboard…"** | Make sure the terminal running Flowboard is still open; the board catches up when it's back |
| **Port 4317 is already in use** | `FLOWBOARD_PORT=4320 npm start`, then open http://127.0.0.1:4320 |
| **`web/dist not found`** | Run `npm run build` before `npm start` |
| **npm warns about install scripts** | Safe to ignore; Flowboard doesn't need them |
| **Telegram bot doesn't answer** | Flowboard must be running; check **Settings → Telegram** shows your chat as paired |
| **Telegram buttons show "loading" and nothing happens, or replies come minutes late** | The computer went to sleep. Turn on **Settings → Sleep → Keep this Mac awake**, and keep the lid open |

## Updating and uninstalling

**Update:** `git pull && npm install && npm run build`, then restart `npm start`.

**Uninstall:**

1. Use **Reset card** on cards with a worktree, or after deleting `.flowboard/` run
   `git worktree prune` in each mapped repository.
2. Delete the Flowboard folder (including `.flowboard/`). Local ticket branches (`<KEY>-…`) stay in your
   repositories until you delete them with `git branch -D`.
3. Revoke what you created: the Jira API token (id.atlassian.com → Security → API tokens), the Telegram
   bot (`/deletebot` in @BotFather), and `gh auth logout` if you no longer need the GitHub CLI.

## Development

```
server/            Hono API: Jira client, git/gh helpers, Agent SDK stage runner, YOLO pipeline,
  telegram/        Telegram bot, chat assistant and history
shared/            Types shared by server and UI
web/               React board (Vite)
stages.config.json Stage defaults (models, skills, tools, images, instructions)
.flowboard/        Local state (gitignored)
```

Run `npm run dev` for auto-reload and `npm run typecheck` before sending changes. Issues and pull
requests are welcome.

### Limitations

- Jira Cloud only (Jira Server/Data Center use a different authentication).
- One stage runs at a time per card; different cards run in parallel.
- If Flowboard stops while an agent runs, the run resumes from its saved session a few seconds after
  Flowboard starts again (the step in flight is redone). Paused runs stay paused. After 5 restarts in a
  row a run is marked failed instead.
- Jira ticket status isn't changed when you move cards.

## License

[MIT](LICENSE)
