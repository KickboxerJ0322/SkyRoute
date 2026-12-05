import test from 'node:test';
import assert from 'node:assert/strict';
import {createDepartureQuota} from '../server/departureQuota.mjs';
import {createApp} from '../server/index.mjs';

test('shared daily limit permits five calls, rejects sixth, resets at midnight JST',async()=>{
  let instant=Date.parse('2026-12-05T14:59:59Z');
  const quota=createDepartureQuota({now:()=>instant,persistent:false});
  assert.equal((await quota.status()).used,0);
  const results=await Promise.allSettled(Array.from({length:12},()=>quota.consume()));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,5);
  assert.equal((await quota.status()).used,5);
  instant+=1000;
  assert.deepEqual(await quota.consume(),{date:'2026-12-06',used:1,limit:5,remaining:4,timezone:'Asia/Tokyo'});
});

test('Firestore compare-and-swap survives new service instances and concurrent requests',async()=>{
  let count=0,version=0;
  const fetcher=async(url,options={})=>{
    if(url.includes('metadata.google'))return new Response(url.endsWith('/token')?' {"access_token":"test"}':'test-project');
    if(options.method==='PATCH') {
      const query=new URL(url).searchParams;
      if(version ? query.get('currentDocument.updateTime')!==String(version) : query.get('currentDocument.exists')!=='false')return new Response('',{status:409});
      count=Number(JSON.parse(options.body).fields.used.integerValue);version++;
      return Response.json({});
    }
    return version?Response.json({fields:{used:{integerValue:String(count)}},updateTime:String(version)}):new Response('',{status:404});
  };
  const service=()=>createDepartureQuota({persistent:true,fetcher});
  const attempts=await Promise.allSettled(Array.from({length:9},()=>service().consume()));
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,5);
  assert.equal((await service().status()).used,5);
});

test('storage failure prevents departure fetch, Basic auth is removed even with old secret',async()=>{
  const old=process.env.SKYROUTE_BASIC_AUTH_PASSWORD;
  process.env.SKYROUTE_BASIC_AUTH_PASSWORD='old-secret';
  let calls=0;
  const quota=createDepartureQuota({persistent:false});
  const app=createApp({quota,api:{mode:'mock',departures:async()=>{calls++;return {data:[]};}}});
  if(old===undefined)delete process.env.SKYROUTE_BASIC_AUTH_PASSWORD;else process.env.SKYROUTE_BASIC_AUTH_PASSWORD=old;
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.address().port}`;
  try {
    for(let n=1;n<=5;n++) {
      const result=await fetch(base+'/api/flights/departures');
      assert.equal(result.status,200);assert.equal(result.headers.get('www-authenticate'),null);
      assert.equal((await result.json()).quota.used,n);
    }
    const denied=await fetch(base+'/api/flights/departures?airport=RJAA');
    assert.equal(denied.status,429);assert.equal((await denied.json()).quota.used,5);assert.equal(calls,5);
    assert.equal((await fetch(base+'/api/flights/departures/quota')).status,200);
  } finally {await new Promise(resolve=>app.close(resolve));}
  const unavailable=createDepartureQuota({persistent:true,fetcher:async()=>{throw new Error('offline');}});
  await assert.rejects(unavailable.consume(),{code:'DEPARTURES_QUOTA_UNAVAILABLE'});
});
