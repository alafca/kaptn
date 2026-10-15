// The settings kaptn shows for each agent: a curated subset of each agent's documented config
// (Claude Code settings.json, Codex 0.162 config.toml schema, opencode config/tui schemas, 2026-10).
// Anything not listed stays editable in the file itself ("open file").

export type Field = {
  key: string; // dotted path inside the file
  file: string; // which of the account's files: "settings" | "config" | "tui"
  label: string;
  type: "bool" | "enum" | "string" | "number";
  options?: string[];
  help: string;
};

const f = (file: string, key: string, type: Field["type"], help: string, options?: string[], label?: string): Field => ({
  file,
  key,
  type,
  help,
  options,
  label: label ?? key,
});

export const AGENT_SETTINGS: Record<string, { file: string; groups: [string, Field[]][] }> = {
  claude: {
    file: "settings.json",
    groups: [
      ["model", [
        f("settings", "model", "string", "Default model for new sessions (alias like opus/sonnet or a full model id)."),
        f("settings", "effortLevel", "enum", "Default reasoning effort.", ["low", "medium", "high", "xhigh"]),
        f("settings", "alwaysThinkingEnabled", "bool", "Extended thinking (off disables it)."),
        f("settings", "showThinkingSummaries", "bool", "Show thinking summaries when expanded (Ctrl+O)."),
        f("settings", "fastMode", "bool", "Fast mode (supported Opus models only)."),
      ]],
      ["permissions", [
        f("settings", "permissions.defaultMode", "enum", "Permission mode new sessions start in.", ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"]),
      ]],
      ["interface", [
        f("settings", "theme", "enum", "Claude Code's own color theme.", ["auto", "dark", "light", "dark-daltonized", "light-daltonized", "dark-ansi", "light-ansi"]),
        f("settings", "outputStyle", "string", "Output style name, e.g. Explanatory."),
        f("settings", "viewMode", "enum", "How much tool detail is shown inline.", ["default", "verbose", "focus"]),
        f("settings", "editorMode", "enum", "Prompt key bindings.", ["normal", "vim"]),
        f("settings", "spinnerTipsEnabled", "bool", "Tips under the spinner."),
        f("settings", "language", "string", "Language Claude replies in."),
        f("settings", "preferredNotifChannel", "enum", "How Claude notifies you.", ["auto", "terminal_bell", "iterm2", "iterm2_with_bell", "kitty", "ghostty", "notifications_disabled"]),
      ]],
      ["behaviour", [
        f("settings", "autoContinueAtUsageLimit", "bool", "Wait and continue by itself after a usage limit resets (on by default)."),
        f("settings", "autoCompactEnabled", "bool", "Compact the conversation automatically when context fills."),
        f("settings", "cleanupPeriodDays", "number", "Days to keep transcripts (min 1, default 30)."),
        f("settings", "respectGitignore", "bool", "The @ file picker skips gitignored files."),
        f("settings", "defaultShell", "enum", "Shell for ! commands.", ["bash", "powershell"]),
        f("settings", "autoUpdatesChannel", "enum", "Update channel (stable lags about a week).", ["latest", "stable"]),
      ]],
      ["attribution", [
        f("settings", "attribution.commit", "string", "Commit trailer Claude adds (empty hides it)."),
        f("settings", "attribution.pr", "string", "Text Claude adds to pull requests (empty hides it)."),
      ]],
    ],
  },
  codex: {
    file: "config.toml",
    groups: [
      ["model", [
        f("config", "model", "string", "Model to use, e.g. gpt-5.6-luna."),
        f("config", "model_reasoning_effort", "enum", "Reasoning effort (levels depend on the model).", ["low", "medium", "high", "xhigh", "max"]),
        f("config", "model_reasoning_summary", "enum", "How much reasoning summary to show.", ["auto", "concise", "detailed", "none"]),
        f("config", "model_verbosity", "enum", "Answer length for GPT-5 models.", ["low", "medium", "high"]),
        f("config", "service_tier", "enum", "Service tier to request.", ["default", "priority", "flex"]),
      ]],
      ["safety", [
        f("config", "approval_policy", "enum", "When Codex asks before acting.", ["on-request", "never"]),
        f("config", "sandbox_mode", "enum", "Sandbox for shell commands.", ["read-only", "workspace-write", "danger-full-access"]),
        f("config", "sandbox_workspace_write.network_access", "bool", "Network access inside workspace-write."),
        f("config", "web_search", "enum", "Web search tool.", ["disabled", "cached", "indexed", "live"]),
      ]],
      ["interface", [
        f("config", "file_opener", "enum", "Editor that file citations open in.", ["vscode", "vscode-insiders", "windsurf", "cursor", "none"]),
        f("config", "hide_agent_reasoning", "bool", "Hide reasoning events."),
        f("config", "show_raw_agent_reasoning", "bool", "Show raw reasoning content."),
        f("config", "tui.animations", "bool", "Animations in the TUI."),
        f("config", "tui.show_tooltips", "bool", "Tooltips in the TUI."),
        f("config", "tui.vim_mode_default", "bool", "Start the prompt in vim mode."),
        f("config", "tui.notifications", "bool", "Desktop notifications from the TUI."),
        f("config", "tui.alternate_screen", "enum", "Full-screen (alternate screen) mode.", ["auto", "always", "never"]),
      ]],
      ["history", [
        f("config", "history.persistence", "enum", "Whether prompt history is saved.", ["save-all", "none"]),
        f("config", "check_for_update_on_startup", "bool", "Check for updates on start (kaptn turns this off in its panes anyway)."),
      ]],
    ],
  },
  opencode: {
    file: "opencode.jsonc · tui.jsonc (shared by all opencode accounts)",
    groups: [
      ["model", [
        f("config", "model", "string", "Default model, as provider/model."),
        f("config", "small_model", "string", "Model for small tasks like titles, as provider/model."),
        f("config", "default_agent", "string", "Default primary agent, e.g. build."),
      ]],
      ["permissions", [
        f("config", "permission.edit", "enum", "File edits.", ["ask", "allow", "deny"]),
        f("config", "permission.bash", "enum", "Shell commands.", ["ask", "allow", "deny"]),
        f("config", "permission.webfetch", "enum", "Fetching web pages.", ["ask", "allow", "deny"]),
      ]],
      ["behaviour", [
        f("config", "update", "enum", "Updates.", ["disable", "notify", "auto"]),
        f("config", "share", "enum", "Session sharing.", ["manual", "auto", "disabled"]),
        f("config", "snapshot", "bool", "Snapshots for undo and revert."),
        f("config", "compaction.auto", "bool", "Compact automatically when context is full."),
        f("config", "compaction.prune", "bool", "Prune old tool outputs."),
        f("config", "username", "string", "Display name."),
        f("config", "logLevel", "enum", "Log level.", ["DEBUG", "INFO", "WARN", "ERROR"]),
      ]],
      ["interface (tui.jsonc)", [
        f("tui", "theme", "string", "opencode's color theme name."),
        f("tui", "mouse", "bool", "Mouse support."),
        f("tui", "diff_style", "enum", "How diffs are shown.", ["auto", "stacked"]),
      ]],
    ],
  },
};
