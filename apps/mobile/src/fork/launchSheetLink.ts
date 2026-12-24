let heldPath: string | undefined;

/**
 * Holds an Android launch link that opens a sheet. React Native Screens sizes a sheet in the launch
 * state before its container has a height, which leaves it collapsed at the bottom of the screen.
 */
export function holdLaunchSheetLink(url: string, opensSheet: (path: string) => boolean): boolean {
  const path = url.replace(/^t3code(?:-dev|-preview)?:\/*/, "/");
  if (!path.startsWith("/") || !opensSheet(path)) return false;
  heldPath = path;
  return true;
}

export function takeLaunchSheetPath(): string | undefined {
  const path = heldPath;
  heldPath = undefined;
  return path;
}
