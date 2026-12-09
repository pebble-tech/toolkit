// Stack and product naming with no Pulumi SDK import, so the `pebble-infra` CLI shares it with `Stage` without
// loading the engine.
import { NamespaceError, StageError } from './errors.js';
import type { StageEnv, StageKind } from './stage.js';

/** One DNS label. A hyphen would let `*-<product>.*` match another product that ends in `-<product>`. */
export const LABEL = /^[a-z][a-z0-9]{1,}$/;
const PREVIEW = /^pr-([1-9][0-9]*)$/;

/**
 * Throws StageError unless `product` is one DNS label, not an env word and not `pebble`. `pebble-*` names are shared
 * infrastructure's (`pebble-stg`, `pebble-prd-shared`); a product's names are `<product>-<env>`, and a product id has no
 * hyphen, so only the id `pebble` itself could fall inside them. `pebbletech` or `pebbleshop` cannot.
 */
export function assertProduct(product: string): void {
  if (!LABEL.test(product)) {
    throw new StageError(
      `product id "${product}" must be one DNS label: lowercase letters and digits, no hyphen, at least two characters`
    );
  }
  // `staging` or `pr` as the whole id would let one product's names fall inside another's `<product>-<env>-*` scope.
  if (['pr', 'staging', 'prod', 'shared'].includes(product)) {
    throw new StageError(`product id "${product}" is an env word (pr, staging, prod, shared)`);
  }
  if (product === 'pebble') {
    throw new StageError('product id "pebble" is reserved: `pebble-*` names are shared infrastructure\'s');
  }
}

export function parseEnv(stack: string): { env: StageEnv; kind: StageKind; pr?: number } {
  if (stack === 'staging' || stack === 'prod' || stack === 'shared') return { env: stack, kind: stack };
  const preview = PREVIEW.exec(stack);
  if (preview) return { env: stack as StageEnv, kind: 'preview', pr: Number(preview[1]) };
  throw new StageError(`stack "${stack}" is not one of pr-<n>, staging, prod or shared`);
}

/** Which stage a stack name deploys: `preview` for every `pr-<n>`. Throws StageError for any other name. */
export function stackKind(stack: string): StageKind {
  return parseEnv(stack).kind;
}

/**
 * Postgres database name for a product stack: `<product>_stg`, `<product>_prd` or `<product>_pr_<n>`, dashes as
 * underscores. `Stage.databaseName()` and the CLI's preview reset both read it.
 */
export function databaseName(product: string, stack: string): string {
  const { kind, pr } = parseEnv(stack);
  if (kind === 'shared') throw new StageError('the shared stack has no database');
  const suffix = kind === 'prod' ? 'prd' : kind === 'staging' ? 'stg' : `pr_${pr}`;
  return `${product.replaceAll('-', '_')}_${suffix}`;
}

/**
 * The zones Pebble's stage hostnames (`<kind>-<product>[-<suffix>].<zone>`) live in. A custom hostname's zone may be
 * one of them, or a client's zone, but never a name inside one.
 */
export const STAGE_ZONES: readonly string[] = ['pebbletech.my'];

/** Two or more lowercase DNS labels, no trailing dot: `pebbletech.my`, `new.pebbletech.my`. */
const FQDN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Throws unless `hostname` may be one of a product's custom or apex hostnames: a lowercase FQDN that is `zoneName` or
 * inside it, with no hyphen in any label below the zone (`NamespaceError`), and `zoneName` not a name inside one of
 * `stageZones`. `Stage.assertCustomHostname` (prod only) and `pebble-infra site bootstrap` both call it.
 */
export function assertCustomHostname(
  hostname: string,
  zoneName: string,
  stageZones: readonly string[] = STAGE_ZONES
): void {
  if (!FQDN.test(zoneName) || zoneName.length > 253) {
    throw new NamespaceError(`zone "${zoneName}" is not a lowercase domain name such as pebbletech.my`);
  }
  if (!FQDN.test(hostname) || hostname.length > 253) {
    throw new NamespaceError(`hostname "${hostname}" is not a lowercase domain name`);
  }
  if (hostname !== zoneName && !hostname.endsWith(`.${zoneName}`)) {
    throw new NamespaceError(`hostname "${hostname}" is not in the zone ${zoneName}`);
  }
  const stageZone = stageZones.find((zone) => zoneName.endsWith(`.${zone}`));
  if (stageZone) {
    throw new NamespaceError(
      `zone "${zoneName}" is a name inside the stage zone ${stageZone}: name ${stageZone} as the zone of "${hostname}"`
    );
  }
  const below = hostname === zoneName ? [] : hostname.slice(0, -zoneName.length - 1).split('.');
  if (below.some((label) => label.includes('-'))) {
    throw new NamespaceError(
      `hostname "${hostname}" is shaped like a stage hostname (<kind>-<product>[-<suffix>].<apex>): ` +
        'a custom hostname has no hyphen below its zone'
    );
  }
}
