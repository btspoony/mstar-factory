/**
 * NSH bundler alias for `@mstar-factory/node`: re-exports only the pure-domain
 * functions the single-process Hub calls, avoiding the package index and its
 * Node-only workspace modules. TypeScript still resolves the real package.
 */
export {
  appendArchiveEntries,
  appendArchiveEntry,
  appendEpisodeTransition,
  appendModelCall,
  claimHumanTurn,
  claimWake,
  findHumanTurn,
  listArchiveEntries,
  listArchiveTail,
  listEpisodeEntries,
  listOpenEpisodes,
  listRecordedFactories,
  openEpisode,
  recordEpisodeProcess,
  replayProjection,
} from "../../../packages/node/src/workspace/foreman-archive.ts";
export { readFactories, writeFactory } from "../../../packages/node/src/workspace/factory-registry.ts";
export { createFactory } from "../../../packages/node/src/domain/factory.ts";
export { escalateToHuman } from "../../../packages/node/src/workspace/factory-tools.ts";
