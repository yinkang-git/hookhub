import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// Codes raised only by Broker admin commands or at startup; they never reach the client over HTTP.
const adminOnly=new Set(['revoke-first','terminal-required','unknown-format']);

// Collect the last string argument of every check(...) and new Denied(...) in broker/*.js.
function brokerRefusals(){
  const dir=fileURLToPath(new URL('../broker/',import.meta.url));
  const codes=new Set();
  for(const file of readdirSync(dir).filter(f=>f.endsWith('.js'))){
    const source=readFileSync(dir+file,'utf8');
    for(const start of source.matchAll(/(?<![\w.])(?:check|new Denied)\(/g)){
      let depth=1,i=start.index+start[0].length,quote=null;
      for(;i<source.length&&depth;i++){
        const c=source[i];
        if(quote){if(c==='\\')i++;else if(c===quote)quote=null;}
        else if(c==='\''||c==='"'||c==='`')quote=c;
        else if(c==='(')depth++;
        else if(c===')')depth--;
      }
      const code=/(?:^|,)\s*'([a-z]+(?:-[a-z]+)*)'\s*\)$/.exec(source.slice(start.index+start[0].length,i))?.[1];
      if(code)codes.add(code);
    }
  }
  return codes;
}

test('client whitelist matches every refusal code the Broker can send',async()=>{
  const {brokerCodes}=await import('../agent/hgc.mjs');
  const sent=[...brokerRefusals()].filter(code=>!adminOnly.has(code));
  // check() without a reason refuses with 'denied'; unexpected errors are sent as 'unavailable'.
  sent.push('denied','unavailable');
  assert.deepEqual([...brokerCodes].sort(),[...new Set(sent)].sort());
});

test('Broker refusal scan finds multi-line checks',()=>{
  const codes=brokerRefusals();
  for(const code of ['target-changed','not-ready','pr-mismatch','forbidden-path','invalid-json','inactive'])
    assert.ok(codes.has(code),code);
});
