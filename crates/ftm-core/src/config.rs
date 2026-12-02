use serde::{Deserialize, Serialize};
use std::path::Path;

/// Per-repo settings from `~/.config/ftm/repos/<repo>.toml`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RepoConfig {
    pub base: Option<String>,
    pub setup: Option<String>,
    /// Which gitignored paths to copy into new worktrees. Untracked, non-ignored files are always copied.
    pub copy_ignored: CopyIgnored,
    /// Names or globs skipped on top of [`DEFAULT_COPY_IGNORED_EXCLUDE`] when `copy_ignored` is `true`.
    pub copy_ignored_exclude: Vec<String>,
}

/// Skipped at any depth when copying all gitignored paths: big, rebuildable, or machine-specific.
pub const DEFAULT_COPY_IGNORED_EXCLUDE: &[&str] = &[
    ".venv",
    "venv",
    "node_modules",
    "target",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    ".mypy_cache",
    ".tox",
    ".DS_Store",
];

/// `copy_ignored = true` (the default) copies every gitignored path except the excludes, `false` copies none, and a
/// list of globs copies only the paths they match, with no excludes applied.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum CopyIgnored {
    All(bool),
    Only(Vec<String>),
}

impl Default for CopyIgnored {
    fn default() -> Self {
        CopyIgnored::All(true)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("reading {path}: {source}")]
    Io { path: String, source: std::io::Error },
    #[error("parsing {path}: {source}")]
    Parse { path: String, source: toml::de::Error },
}

impl RepoConfig {
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let display = path.display().to_string();
        match std::fs::read_to_string(path) {
            Ok(s) => toml::from_str(&s).map_err(|source| ConfigError::Parse { path: display, source }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(source) => Err(ConfigError::Io { path: display, source }),
        }
    }
}

/// App settings from `config.toml` in the config dir.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub terminal: TerminalSettings,
    pub theme: ThemeSettings,
    pub sounds: SoundSettings,
    pub updates: UpdateSettings,
    pub workspaces: WorkspaceSettings,
    pub notifications: NotificationSettings,
    pub tasks: TaskSettings,
    pub prs: PrSettings,
}

/// The PR manager. Every key is left out of the file while unset, so a settings save from an app that does not know
/// them leaves them alone.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PrSettings {
    /// Off, ftmd stops polling, agents are not told about it, and the hook tracks nothing. Unset means on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// Seconds between polls of each open PR; at least `MIN_POLL_SECS`. Unset means `DEFAULT_POLL_SECS`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poll_secs: Option<u64>,
    /// The `gh` to run. Unset looks on PATH, then in the usual Homebrew and /usr/local places.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gh: Option<String>,
    /// Which changes are typed into the owning agent's pane. Unset means `pr::DEFAULT_NOTIFY`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify: Option<Vec<crate::pr::PrEvent>>,
}

pub const DEFAULT_POLL_SECS: u64 = 90;
pub const MIN_POLL_SECS: u64 = 15;

impl PrSettings {
    pub fn enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    pub fn poll_secs(&self) -> u64 {
        self.poll_secs.unwrap_or(DEFAULT_POLL_SECS).max(MIN_POLL_SECS)
    }

    pub fn notifies(&self, event: crate::pr::PrEvent) -> bool {
        self.notify.as_deref().unwrap_or(crate::pr::DEFAULT_NOTIFY).contains(&event)
    }
}

/// Desktop notifications: an agent needing input, a new task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct NotificationSettings {
    pub enabled: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        NotificationSettings { enabled: true }
    }
}

/// The task inbox (`ftm ask` / `ftm flag`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TaskSettings {
    /// Agents are told how to use it when their session starts, `ftm ask`/`ftm flag` work, and the app shows the
    /// Tasks tab. Off, none of that happens.
    pub enabled: bool,
}

impl Default for TaskSettings {
    fn default() -> Self {
        TaskSettings { enabled: true }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkspaceSettings {
    /// The color the app gives workspaces spawned from a folder that has none of its own, as `Folder::color` takes
    /// it; empty gives none.
    pub folder_color: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateSettings {
    /// Look for a newer release, hourly. Unset means on for every install but a dev build.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check: Option<bool>,
    /// The channel to update from. Unset means this build's own; the other one is offered as a switch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<Channel>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Stable,
    Nightly,
}

impl Channel {
    /// The channel this build was made for.
    pub fn current() -> Self {
        if crate::paths::CHANNEL == "nightly" {
            Channel::Nightly
        } else {
            Channel::Stable
        }
    }
}

/// Keys the app owns that are left out while unset, so saving has to remove them rather than leave the old value.
const OPTIONAL_KEYS: &[(&str, &str)] = &[("updates", "check"), ("updates", "channel")];

/// Sounds the app plays on status changes, by name from its sound list; an empty name plays nothing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SoundSettings {
    /// An agent started waiting on you.
    pub needs_input: String,
    /// An agent finished its turn while you were not looking at it.
    pub completed: String,
    /// 0 to 1.
    pub volume: f32,
    /// Hold `completed` while the agent still has background subagents running, so their hand-backs don't each play it.
    pub wait_for_subagents: bool,
}

impl Default for SoundSettings {
    fn default() -> Self {
        SoundSettings {
            needs_input: "Clink".into(),
            completed: "Done".into(),
            volume: 0.7,
            wait_for_subagents: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ThemeSettings {
    /// Used unless `follow_system` is set.
    pub name: String,
    /// Switch between `dark` and `light` with the system appearance.
    pub follow_system: bool,
    pub dark: String,
    pub light: String,
}

impl Default for ThemeSettings {
    fn default() -> Self {
        ThemeSettings {
            name: crate::theme::DEFAULT_DARK.into(),
            follow_system: false,
            dark: crate::theme::DEFAULT_DARK.into(),
            light: crate::theme::DEFAULT_LIGHT.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TerminalSettings {
    /// A font family name, or a CSS font-family list.
    pub font_family: String,
    pub font_size: f32,
    pub ligatures: bool,
    /// Multiple of the font's natural line height.
    pub line_height: f32,
    /// Which macOS Option keys send Meta (`ESC` + key) instead of composing characters like `∫`.
    pub option_as_meta: OptionAsMeta,
    /// How the wheel scrolls programs that read the mouse or run on the alternate screen (Claude Code's fullscreen
    /// mode, vim, less).
    pub app_scroll: AppScroll,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OptionAsMeta {
    #[default]
    Both,
    Left,
    Right,
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppScroll {
    /// A step per row of wheel travel, as native terminals send.
    #[default]
    Rows,
    /// xterm.js's own steps: at most one per wheel event.
    Xterm,
}

impl Default for TerminalSettings {
    fn default() -> Self {
        TerminalSettings {
            font_family: "Menlo, \"DejaVu Sans Mono\", monospace".into(),
            font_size: 13.0,
            ligatures: false,
            line_height: 1.0,
            option_as_meta: OptionAsMeta::Both,
            app_scroll: AppScroll::Rows,
        }
    }
}

impl Settings {
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let display = path.display().to_string();
        match std::fs::read_to_string(path) {
            Ok(s) => toml::from_str(&s).map_err(|source| ConfigError::Parse { path: display, source }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(source) => Err(ConfigError::Io { path: display, source }),
        }
    }

    /// Rewrites only the keys this struct owns, so other sections and keys in the file survive.
    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        let display = path.display().to_string();
        let io = |source| ConfigError::Io {
            path: display.clone(),
            source,
        };
        let mut doc: toml::Table = match std::fs::read_to_string(path) {
            Ok(s) => toml::from_str(&s).map_err(|source| ConfigError::Parse {
                path: display.clone(),
                source,
            })?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
            Err(e) => return Err(io(e)),
        };
        let ours = toml::Table::try_from(self).expect("settings serialize to a table");
        for (section, key) in OPTIONAL_KEYS {
            if let Some(toml::Value::Table(existing)) = doc.get_mut(*section) {
                existing.remove(*key);
                if existing.is_empty() {
                    doc.remove(*section);
                }
            }
        }
        for (section, values) in ours {
            match (doc.get_mut(&section), values) {
                (Some(toml::Value::Table(existing)), toml::Value::Table(values)) => existing.extend(values),
                (None, toml::Value::Table(values)) if values.is_empty() => {},
                (_, values) => {
                    doc.insert(section, values);
                },
            }
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        std::fs::write(path, toml::to_string_pretty(&doc).expect("toml table serializes")).map_err(io)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_ignored_forms() {
        let parse = |s: &str| toml::from_str::<RepoConfig>(s).unwrap();
        assert_eq!(parse("").copy_ignored, CopyIgnored::All(true));
        assert_eq!(parse("copy_ignored = false").copy_ignored, CopyIgnored::All(false));
        assert_eq!(
            parse("copy_ignored = [\".env\"]").copy_ignored,
            CopyIgnored::Only(vec![".env".into()])
        );
        let c = parse("copy_ignored_exclude = [\"data\", \"*.parquet\"]");
        assert_eq!(c.copy_ignored, CopyIgnored::All(true));
        assert_eq!(c.copy_ignored_exclude, ["data", "*.parquet"]);
    }

    #[test]
    fn settings_round_trip_and_keep_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("ftm-settings-{}", std::process::id()));
        let path = dir.join("config.toml");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(Settings::load(&path).unwrap(), Settings::default());

        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "[terminal]\nfont_size = 15\nfuture = \"keep\"\n\n[other]\nx = 1\n").unwrap();
        let mut settings = Settings::load(&path).unwrap();
        assert_eq!(settings.terminal.font_size, 15.0);
        assert!(!settings.terminal.ligatures);
        assert_eq!(settings.terminal.option_as_meta, OptionAsMeta::Both);
        assert_eq!(settings.terminal.app_scroll, AppScroll::Rows);

        assert_eq!(settings.theme.name, "Supacode Dark");
        settings.terminal.font_family = "FiraCode Nerd Font Mono".into();
        settings.terminal.ligatures = true;
        settings.terminal.option_as_meta = OptionAsMeta::Left;
        settings.terminal.app_scroll = AppScroll::Xterm;
        settings.theme = ThemeSettings {
            name: "Dracula".into(),
            follow_system: true,
            dark: "Nord".into(),
            light: "Supacode Light".into(),
        };
        assert_eq!(settings.sounds.completed, "Done");
        assert!(!settings.sounds.wait_for_subagents);
        settings.sounds.needs_input = String::new();
        settings.sounds.wait_for_subagents = true;
        assert_eq!(settings.workspaces.folder_color, "");
        settings.workspaces.folder_color = "random".into();
        settings.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("future = \"keep\"") && text.contains("[other]"), "{text}");
        assert!(text.contains("option_as_meta = \"left\""), "{text}");
        assert!(text.contains("app_scroll = \"xterm\""), "{text}");
        assert!(text.contains("wait_for_subagents = true"), "{text}");
        assert!(text.contains("[theme]") && text.contains("follow_system = true"), "{text}");
        assert!(text.contains("needs_input = \"\""), "{text}");
        assert!(
            text.contains("[workspaces]") && text.contains("folder_color = \"random\""),
            "{text}"
        );
        assert!(!text.contains("[updates]"), "{text}");
        assert!(settings.notifications.enabled && settings.tasks.enabled);
        settings.notifications.enabled = false;
        settings.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("[notifications]\nenabled = false"), "{text}");
        assert_eq!(Settings::load(&path).unwrap(), settings);

        std::fs::write(&path, "[updates]\ncheck = false\n").unwrap();
        let settings = Settings::load(&path).unwrap();
        assert_eq!(settings.updates.check, Some(false));
        assert_eq!(settings.updates.channel, None);

        std::fs::write(&path, "[updates]\ncheck = true\nchannel = \"nightly\"\nfuture = 1\n").unwrap();
        let mut settings = Settings::load(&path).unwrap();
        assert_eq!(settings.updates.check, Some(true));
        assert_eq!(settings.updates.channel, Some(Channel::Nightly));
        settings.updates.channel = Some(Channel::Stable);
        settings.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("channel = \"stable\"") && text.contains("future = 1"), "{text}");
        assert_eq!(Settings::load(&path).unwrap(), settings);

        // Unset again: the keys go, and so does a section left empty.
        Settings::default().save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            !text.contains("check") && !text.contains("channel") && text.contains("future = 1"),
            "{text}"
        );
        std::fs::write(&path, "[updates]\ncheck = false\n").unwrap();
        Settings::default().save(&path).unwrap();
        assert!(!std::fs::read_to_string(&path).unwrap().contains("[updates]"));

        // An app that never touches [prs] saves without losing it.
        std::fs::write(&path, "[prs]\npoll_secs = 5\nnotify = [\"merged\"]\n").unwrap();
        let prs = Settings::load(&path).unwrap().prs;
        assert_eq!(prs.poll_secs(), MIN_POLL_SECS);
        assert!(prs.enabled() && prs.notifies(crate::pr::PrEvent::Merged));
        assert!(!prs.notifies(crate::pr::PrEvent::ChecksFailed));
        Settings::default().save(&path).unwrap();
        assert_eq!(Settings::load(&path).unwrap().prs, prs);
        assert!(PrSettings::default().notifies(crate::pr::PrEvent::ChecksFailed));
        assert_eq!(PrSettings::default().poll_secs(), DEFAULT_POLL_SECS);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
