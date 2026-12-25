export const resolveCodexSkillRoot = (environment: NodeJS.ProcessEnv = process.env) =>
  environment.T3CODE_CODEX_SKILL_ROOT?.trim() || undefined;
