/** The host paths the sandbox denies, searches and needs to read: per platform, and where the runner's packages are installed. */
import { realpath } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, sep } from "node:path";

/** The manifest through which Node finds a bare package, before following its package link. */
function dependencyManifest(name: string, from: string | URL): string {
  const manifest = findPackageJSON(name, from);
  if (manifest === undefined) {
    throw new Error(`cannot resolve package ${name} from ${from}`);
  }
  return manifest;
}

/** The install directory of package `name` whose manifest is at `manifest`: one level up per segment of the name. */
function installDirectory(name: string, manifest: string): string {
  return name.split("/").reduce((parent) => dirname(parent), dirname(manifest));
}

/** The install directories holding the runner's packages and their transitive dependencies. */
export async function dependencyDirectories(names: ReadonlyArray<string>, from: string | URL): Promise<Array<string>> {
  const directories = new Set<string>();
  for (const name of names) {
    const manifest = dependencyManifest(name, from);
    directories.add(installDirectory(name, manifest));

    const resolved = await realpath(manifest);
    const segments = resolved.split(sep);
    const store = segments.lastIndexOf(".pnpm");
    // pnpm's links can point at sibling packages anywhere in the virtual store, including transitively.
    directories.add(store === -1 ? installDirectory(name, resolved) : segments.slice(0, store + 1).join(sep));
  }
  return [...directories];
}

/** The denied host directories and tool search path for a sandbox platform. */
type HostSandbox = { denyRead: Array<string>; path: Array<string> };

/** The sandbox settings of `platform`. Throws for a platform other than macOS and Linux. */
export function hostSandbox(platform: NodeJS.Platform): HostSandbox {
  switch (platform) {
    case "darwin":
      return {
        denyRead: ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"],
        // The system and Homebrew tool directories, with the Command Line Tools first so git runs without the xcrun shim,
        // which writes to the user's temp dir.
        path: ["/Library/Developer/CommandLineTools/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
      };
    case "linux":
      return {
        denyRead: ["/home", "/root", "/tmp", "/var/tmp", "/mnt", "/media"],
        path: ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
      };
    default:
      throw new Error(`evals runs task sessions on macOS (sandbox-exec) or Linux (bubblewrap); ${platform} is not supported`);
  }
}
