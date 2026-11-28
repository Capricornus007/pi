import { APP_NAME } from "../config.ts";
import { t } from "./i18n/index.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

// Built lazily: t() must not run at module load, before initLocale() sets the locale,
// otherwise every description is frozen to English.
export function builtinSlashCommands(): ReadonlyArray<BuiltinSlashCommand> {
	return [
		{ name: "settings", description: t("Open settings menu") },
		{ name: "model", description: t("Select model (opens selector UI)"), argumentHint: "<provider/model>" },
		{ name: "tree", description: t("Navigate session tree (switch branches)") },
		{ name: "thinking", description: t("Set thinking level"), argumentHint: "<level>" },
		{ name: "scoped-models", description: t("Enable/disable models for Ctrl+P cycling") },
		{ name: "export", description: t("Export session (HTML default, or specify path: .html/.jsonl)") },
		{ name: "import", description: t("Import a JSONL session, preserving its ID and working directory") },
		{ name: "share", description: t("Share session via a Radius artifact or a GitHub gist") },
		{ name: "bug", description: t("Report a bug to the Pi developers"), argumentHint: "<description>" },
		{ name: "copy", description: t("Copy last agent message to clipboard") },
		{ name: "name", description: t("Set session display name") },
		{ name: "session", description: t("Show session info and stats") },
		{ name: "changelog", description: t("Show changelog entries") },
		{ name: "hotkeys", description: t("Show all keyboard shortcuts") },
		{ name: "fork", description: t("Create a new fork from a previous user message") },
		{ name: "clone", description: t("Duplicate the current session at the current position") },
		{ name: "trust", description: t("Save project trust decision for future sessions") },
		{ name: "login", description: t("Configure provider authentication"), argumentHint: "<provider>" },
		{ name: "logout", description: t("Remove provider authentication") },
		{ name: "new", description: t("Start a new session") },
		{ name: "compact", description: t("Manually compact the session context") },
		{ name: "resume", description: t("Resume another session") },
		{ name: "reload", description: t("Reload keybindings, extensions, skills, prompts, themes, and context files") },
		{ name: "quit", description: t`Quit ${APP_NAME}` },
	];
}
