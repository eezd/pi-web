# Pi Web

Pi Web hosts coding-agent sessions for user-selected projects while keeping the web server's runtime concerns separate from project work.

## Language

**Host Runtime Environment**:
The environment owned by the Pi Web server and its framework runtime.
_Avoid_: Project environment, shell environment

**Project Command Environment**:
The environment presented to a command that Pi Web runs on behalf of a user-selected project.
_Avoid_: Host environment, inherited environment

**Built-in Project Shell**:
A shell entry point owned and operated by Pi Web for commands associated with a project.
_Avoid_: Extension shell, arbitrary child process

## Agent instructions

Updated 2026-11-16:

- Shared user rules now live in `/root/.pi/agent/AGENTS.md` (the agent directory selected by `PI_CODING_AGENT_DIR`). The user's general-purpose project file was moved there without content changes.
- The repository's `AGENTS.md` retains Pi Web-specific development guidance, topic-note links, and the custom release policy. Read it together with the global instructions before changing this project.
- `subagents.defaultInheritGlobalContext` is enabled in `/root/.pi/agent/settings.json` so available built-in children inherit the shared rules. Existing model and thinking assignments were preserved. `worker-deep` is currently only a settings override; this installed plugin has no separate agent with that name.
- Verification: Pi's installed context loader finds the unchanged global file both in this project and in an unrelated empty directory; all five configured and available built-in roles resolve global-context inheritance to true. A fresh scout outside the project accurately quoted the injected global language, Git attribution, memory-file and SQL/subprocess rules. Its saved session confirms zero tool calls, so the result verifies automatic prompt inheritance rather than a manual file read. The temporary verification directory was removed; `git diff --check` passed.
