const NON_AUDIO_GEMINI_PATTERNS = [/(?:^|-)carbon(?:$|-)/, /(?:^|-)orchestrator(?:$|-)/];

/** Only Gemini models outside Carbon and Orchestrator accept inline audio on Antigravity. */
export function antigravityModelSupportsAudioInput(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized.startsWith("gemini-")) return false;
  return !NON_AUDIO_GEMINI_PATTERNS.some((pattern) => pattern.test(normalized));
}
