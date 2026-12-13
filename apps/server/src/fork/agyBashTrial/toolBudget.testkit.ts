// The trial replaces the legacy launcher. Count the larger of the two visible catalogs.
export function stringifyLargestToolList(tools: ReadonlyArray<{ readonly name: string }>) {
  const legacy = JSON.stringify(tools.filter((tool) => tool.name !== "bash"));
  const trial = JSON.stringify(tools.filter((tool) => tool.name !== "t3_background_job_start"));
  return Buffer.byteLength(trial) > Buffer.byteLength(legacy) ? trial : legacy;
}
