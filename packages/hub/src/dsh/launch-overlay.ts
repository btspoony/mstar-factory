/**
 * Binds one launch to the composition admission validated. The live overlay path stays mutable and
 * a launch may wait behind the shared child lease, so the launch loads the exact bytes the boundary
 * checks read, from the attempt's own directory, with the plugin resolvable beside them.
 */
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  checkLaunchComposition,
  defaultModelOf,
  launchComposition,
  overlayRows,
  type OverlayRow,
  type ProfileContract,
} from "./contract.ts";
import { loadOverlay, type NormalizedTree, type NormalizedValue } from "./yaml.ts";

/** The provider/model `initialize` must name, read from the composition admission validated. */
export interface LaunchModel {
  readonly provider: string;
  readonly model: string;
}

/** One validated launch composition: the overlay bytes, the plugin they resolve, and the model. */
export interface LaunchComposition {
  readonly overlay: string;
  readonly plugin: string;
  readonly model: LaunchModel | null;
}

/** The attempt directory's overlay file the child loads instead of the live path. */
export interface MaterializedOverlay {
  readonly patch: string;
}

/**
 * Reads and validates the live overlay once. The returned bytes are the composition the caller must
 * launch: re-reading the path afterwards would accept a replacement the checks never saw.
 */
export function validateOverlay(
  path: string | null,
  base: NormalizedTree,
  contract: ProfileContract,
  normativeRows: readonly OverlayRow[] | null,
  plugin: string,
): LaunchComposition | null {
  if (path === null || normativeRows === null) return null;
  let overlay: string;
  let parsed: NormalizedValue;
  try {
    overlay = readFileSync(path, "utf8");
    parsed = loadOverlay(overlay);
  } catch {
    return null;
  }
  const rows = overlayRows(parsed);
  if (rows === null) return null;
  if (checkLaunchComposition(contract, base, normativeRows, rows).length !== 0) return null;
  return { overlay, plugin, model: defaultModelOf(launchComposition(base, rows)) };
}

/**
 * Writes the validated bytes into the attempt directory beside a link to the plugin, so the
 * profile's relative `name` resolves there. The attempt directory is the retention owner; a failure
 * refuses the launch rather than falling back to the live path.
 */
export function materializeOverlay(
  composition: Pick<LaunchComposition, "overlay" | "plugin">,
  readyDir: string,
): MaterializedOverlay | null {
  try {
    const patch = join(readyDir, "overlay.yml");
    writeFileSync(patch, composition.overlay, { mode: 0o600 });
    const link = join(readyDir, basename(composition.plugin));
    // A stale attempt may leave the link behind; it must point at this launch's plugin.
    rmSync(link, { force: true });
    symlinkSync(composition.plugin, link);
    return { patch };
  } catch {
    return null;
  }
}

/** The launch args with the materialized overlay in place of the live path; `null` when there is none. */
export function overlayArgs(args: readonly string[], patch: string): string[] | null {
  const index = args.indexOf("--patch");
  if (index < 0 || index + 1 >= args.length) return null;
  const next = [...args];
  next[index + 1] = patch;
  return next;
}
