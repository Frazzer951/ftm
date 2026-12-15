pub mod color;
pub mod config;
pub mod model;
pub mod paths;
pub mod pr;
pub mod protocol;
pub mod repo;
pub mod task;
pub mod theme;
pub mod time;

pub const ENV_SOCKET: &str = "FTM_SOCKET";
pub const ENV_WORKSPACE_ID: &str = "FTM_WORKSPACE_ID";
pub const ENV_PANE_ID: &str = "FTM_PANE_ID";
pub const ENV_NAME: &str = "FTM_NAME";
/// Read by ftmd: the command an agent pane runs instead of `claude` (tests point it at a fake agent).
pub const ENV_AGENT_CMD: &str = "FTM_AGENT_CMD";
/// Read by ftmd: the `gh` it runs to poll PRs, ahead of `[prs] gh` (tests point it at a fake).
pub const ENV_GH: &str = "FTM_GH";
