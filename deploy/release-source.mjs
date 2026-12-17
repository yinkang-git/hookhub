import { isAbsolute, normalize } from 'node:path';
import { assertSHA } from './release-core.mjs';
import { listenerPort } from '../src/settings.js';

export function releaseArgs(args) {
  const [action,input,...rest]=args;
  if (!['prepare','deploy','rollback'].includes(action))
    throw new Error('Usage: hookhub-release prepare|deploy|rollback <full-sha> [expected-port] [--bundle <absolute-path> --main-sha <verified-main-sha>]');
  const sha=assertSHA(input);
  const expectedPort=rest.length && !rest[0].startsWith('--') ? listenerPort(rest.shift()) : undefined;
  let expectedCurrent;
  const guard=rest.indexOf('--expected-current');
  if (guard!==-1) {
    if (action!=='deploy' || guard!==rest.length-2) throw new Error('Invalid --expected-current for deploy.');
    expectedCurrent=assertSHA(rest[guard+1]);
    rest.splice(guard);
  }
  const options={action,sha,expectedPort,...(expectedCurrent?{expectedCurrent}:{})};
  if (!rest.length) return {...options,source:null};
  const [bundleFlag,bundle,mainFlag,main]=rest;
  if (action==='rollback' || rest.length!==4 || bundleFlag!=='--bundle' || mainFlag!=='--main-sha' ||
      !isAbsolute(bundle??'') || normalize(bundle)!==bundle)
    throw new Error('Only prepare or deploy accepts --bundle <absolute-path> --main-sha <verified-main-sha>.');
  return {...options,source:{bundle,main:assertSHA(main)}};
}

export function importApprovedSource(git, source, sha) {
  const main=assertSHA(source.main);
  assertSHA(sha);
  const ref='refs/remotes/origin/main';
  git(['fetch','--quiet','--no-tags',source.bundle,'+'+ref+':'+ref],{timeout:120_000});
  if (git(['rev-parse','--verify',ref+'^{commit}']).trim()!==main)
    throw new Error('The bundle main tip does not match the independently reviewed origin/main SHA.');
  if (!git(['rev-list','--first-parent',ref]).split('\n').includes(sha))
    throw new Error('The SHA is not on the first-parent history of the approved origin/main.');
}
