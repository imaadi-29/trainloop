# TrainLoop

**Turn SOPs into live, graded staff training from inside Claude, with no AI inside the app.**

A manager pastes a procedure into Claude. Claude writes the lesson and quiz and saves it into TrainLoop through MCP. The manager reviews it, edits it and publishes it. Staff take it from a link on their phone, and TrainLoop grades every answer. The manager (or Claude, through MCP) can then see who passed.

## How it works

```
Manager in Claude ──▶ Claude writes lesson + quiz ──▶ MCP tool call ──▶ TrainLoop server ──▶ Postgres
                                                                              │
                         Manager edits & publishes in web app ◀──────────────┤
                         Staff take quiz via link (graded on server) ◀───────┘
```

- **Claude does:** reading the SOP, writing the lesson sections, writing the quiz questions and explanations.
- **TrainLoop does (deterministic code only):** validating, storing, editing, publishing, hosting the staff link, grading, and tracking results.
- **No AI SDKs or keys** are in the codebase: `grep -ri "openai\|anthropic" src public` finds nothing.

## MCP tools

| Tool | What it does |
|---|---|
| `create_training_module` | Saves a new module (sections and quiz) as a **draft** and returns the editor link |
| `list_training_modules` | Lists modules with status, attempts and passes |
| `get_training_module` | Returns the full content, including the manager's manual edits |
| `update_training_module` | Replaces the fields you pass (title, summary, sections, questions, pass mark) |
| `get_training_results` | Shows who passed and who hasn't yet, with scores (for one module or all) |

Publishing is deliberately left to a human in the app. Staff never see AI output that nobody has reviewed.

## Stack

- **Server:** Node 20+, Express 5, and the official `@modelcontextprotocol/sdk` (Streamable HTTP, stateless, JSON responses).
- **Database:** PostgreSQL with 4 tables: workspaces, sessions, modules, attempts.
- **Frontend:** plain HTML and JS served by the same process, with no build step.

**Auth:**
- Managers log in with email and password. Passwords are hashed with bcrypt, and sessions use an httpOnly cookie.
- Each workspace has a secret MCP connector URL, `/mcp/<key>`, which keeps every customer's data separate.
- Staff links (`/t/<code>`) work only once a module is published. Correct answers are never sent to the browser.

## Run locally

```bash
npm install
export DATABASE_URL=postgres://user:pass@localhost:5432/trainloop   # any Postgres
npm start                     # http://localhost:3000  (creates tables + demo account)
npm test                      # end-to-end test: MCP client -> DB -> API -> staff attempt -> results
```

## Deploy (Neon + Render, both free)

1. **Database:** at https://neon.tech, create a project and copy the connection string (`postgresql://...?sslmode=require`).
2. **Code:** push this folder to a new GitHub repository.
3. **App:** at https://render.com, choose **New → Blueprint**, pick the repository (it reads `render.yaml`), and paste your Neon string as `DATABASE_URL`. Deploy.
4. Open `https://<your-app>.onrender.com/healthz`. It should return `{"ok":true}`.

On Render's free plan the app goes to sleep after 15 minutes without traffic, and the first request then takes about a minute. **Open the app in a browser before using it from Claude** so it's awake.

## Connect to Claude

1. Log in to the app. The dashboard shows your workspace's **connector URL**.
2. In Claude, go to **Customize → Connectors**, then **+ → Add custom connector**. Name it **TrainLoop**, paste the URL, leave the OAuth fields empty, and click **Add**.
3. In a new chat, enable TrainLoop in the tools menu and ask, for example:
   > Turn this SOP into a TrainLoop training module with a quiz: [paste procedure]

**Test account:** `demo@trainloop.app` / `demo1234`

## Known limitations (MVP)

- **Connector auth is a secret URL rather than OAuth.** It's simple and works with Claude's authless connectors. OAuth is the production upgrade.
- **Staff identify themselves by typing a name;** there are no staff accounts. Each person's latest attempt counts as their status.
- **Staff see the correct answers after submitting.** That suits learning, but a strict exam mode would hide them.
- **Multiple-choice questions only.** There's no file or image upload and no reminders or notifications yet.
