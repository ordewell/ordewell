/**
 * The design kit: icons, Ordewell's glyphs, the status vocabulary and the
 * shared controls. Its own entry, so a host that draws only the chat never
 * bundles Lucide; its looks are in design.css, its sizes in scale.css.
 */
export { Icon, IconButton, type IconComponent, type IconProps, type IconButtonProps } from './design/Icon';
export {
  ICON_STROKE, ICON_STROKE_SMALL, strokeFor, GLYPHS,
  PlanGlyph, LoopGlyph, CheckpointGlyph, RunnerGlyph, MergeAllGlyph, NeedsYouGlyph, ChildPlanGlyph, ViewScopeGlyph,
  type GlyphProps, type IconSize,
} from './design/glyphs';
export { PullIcon, PushIcon } from './design/arrows';
export {
  STATUSES, statusOf, statusLineOf, StatusIndicator,
  type StatusId, type StatusTone, type StatusLook, type StatusIndicatorProps,
} from './design/status';
export { Button, type ButtonProps, type ButtonVariant, type ButtonSize, type ButtonBusyMotion } from './design/Button';
export { SubplannerLimit } from './design/SubplannerLimit';
export { SubplannerNote, useSubplannerNote, type SubplannerNoteState } from './design/SubplannerNote';
export { CopyCommandButton, InstallAgent, useLookForAgents } from './design/agentReady';
export { Badge, type BadgeProps, type BadgeTone } from './design/Badge';
export { runnerName, useRunnerName, RunnerNamesContext, RunnerBadge, type RunnerBadgeProps } from './design/runners';
export { AGENT_SETTINGS_LABEL, AGENT_SETTINGS_HINT, AgentSettingsBadge, type AgentSettingsBadgeProps } from './design/agentSettings';
export { DEFAULT_MODEL_LABEL, modelLabel, effortLabel } from './design/assignment';
export {
  SectionHeader, Card, EmptyState, Toolbar, Kbd,
  type SectionHeaderProps, type CardProps, type EmptyStateProps, type ToolbarProps,
} from './design/layout';
export { Tabs, type TabsProps, type TabItem } from './design/Tabs';
export { LoadingState, type LoadingStateProps } from './design/LoadingState';
export { TracePath } from './design/TracePath';
export {
  AUTONOMY, AUTORUN_HINT, depthHint, MERGE_AT_GATES_HINT, MERGE_AT_GATES_LABEL, PLANNER_HINT, retriesHint, RUNNERS_HINT, SUBPLANNERS_HINT, SUPERVISOR_HINT, SUPERVISOR_LEVELS,
} from './design/runSettings';
