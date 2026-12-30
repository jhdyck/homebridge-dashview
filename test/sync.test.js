import {test} from 'node:test';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createCipheriv} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {Services} from '../dist/services.js';

test('encrypted sync authenticates, rejects tampering and replay, and disables legacy writes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dv-test-'));
  let received;
  const worker={ffmpeg:'test',request:async (action,{raw})=>{received=JSON.parse(raw);}};
  const service=new Services(root,48790,()=>worker,console.warn,'127.0.0.1');
  t.after(()=>service.close());
  await once(service.sync,'listening');
  const key=readFileSync(join(root,'sync.key'),'utf8');
  const url='http://127.0.0.1:48790/sync/';
  const send=(path,body,headers)=>fetch(url+path,{method:'POST',body,headers});
  const challenge=Buffer.from(await (await send('v2/challenge')).arrayBuffer());
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',Buffer.from(key,'base64url'),nonce);
  cipher.setAAD(challenge);
  const packet=Buffer.concat([challenge,nonce,cipher.update('{"events":[],"groceries":["Tea"]}'),cipher.final(),cipher.getAuthTag()]);
  const invalid=Buffer.from(packet);
  invalid[49]^=1;
  assert.equal((await send('v2',invalid)).status,401);
  assert.equal(received,undefined);
  assert.equal((await send('v2',packet)).status,200);
  assert.deepEqual(received.groceries,['Tea']);
  assert.equal((await send('v2',packet)).status,401);
  assert.equal((await send('apple','{}',{'X-DashView':'1',Authorization:'Bearer '+key})).status,426);
  if(process.env.DASHVIEW_TEST_SWIFT){
    const app=spawn('.local/sync-core-test',[],{stdio:['pipe','inherit','inherit']});
    app.stdin.end(key+'\n');
    assert.equal((await once(app,'exit'))[0],0);
    assert.equal(received.events[0].title,'⏰ Meeting');
    assert.equal(received.events[0].visible_until,1800000090);
    assert.equal(received.groceries.length,2);
  }
});
