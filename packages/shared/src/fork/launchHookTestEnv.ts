const LAUNCH_HOOK_ENV_PATTERN = /^(?:.*_)?LAUNCH_HOOK(?:_.*)?$/i;

export function scrubLaunchHookEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (LAUNCH_HOOK_ENV_PATTERN.test(key)) {
      delete env[key];
    }
  }
}
