// Where the installed release is (scripts/release.ts layout): the binary is
// `<root>/releases/<tag>/baton` and `<root>/bin/baton` runs the current tag.

function isFile(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

/** The wrapper of the install `execPath` belongs to; undefined when not run from an install. */
export function installedWrapper(
  execPath: string,
  exists: (path: string) => boolean = isFile,
): string | undefined {
  const root = /^(.*)\/releases\/[^/]+\/baton$/.exec(execPath)?.[1];
  if (root === undefined) return undefined;
  const wrapper = `${root}/bin/baton`;
  return exists(wrapper) ? wrapper : undefined;
}
