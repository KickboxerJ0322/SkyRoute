import { ApiError } from './cache.mjs';

// Compare-and-swap in Firestore keeps the shared budget across instances/restarts.
export function createDepartureQuota({now=Date.now, fetcher=fetch, persistent=!!process.env.K_SERVICE}={}) {
  let memory={};
  async function metadata(path) {
    const response=await fetcher('http://metadata.google.internal/computeMetadata/v1/'+path,{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(5000)});
    if(!response.ok) throw new Error('metadata');
    return response;
  }
  async function access(consume) {
    const date=new Date(now()+9*3600000).toISOString().slice(0,10);
    const snapshot=used=>({date,used,limit:5,remaining:Math.max(0,5-used),timezone:'Asia/Tokyo'});
    if(!persistent) {
      const used=memory[date]||0;
      if(consume&&used>=5) throw Object.assign(new ApiError(429,'DEPARTURES_DAILY_LIMIT'),{quota:snapshot(used)});
      if(consume) memory={[date]:used+1};
      return snapshot(used+Number(consume));
    }
    try {
      const project=process.env.GOOGLE_CLOUD_PROJECT || await (await metadata('project/project-id')).text();
      const {access_token}=await (await metadata('instance/service-accounts/default/token')).json();
      const database=process.env.SKYROUTE_QUOTA_DATABASE||'(default)';
      const url=`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/${encodeURIComponent(database)}/documents/skyroute_departure_quota/${date}`;
      const headers={Authorization:`Bearer ${access_token}`,'Content-Type':'application/json'};
      for(let attempt=0;attempt<10;attempt++) {
        const response=await fetcher(url,{headers,signal:AbortSignal.timeout(5000)});
        if(!response.ok&&response.status!==404) throw new Error('read');
        const doc=response.ok?await response.json():null;
        const used=Number(doc?.fields?.used?.integerValue||0);
        if(!consume) return snapshot(used);
        if(used>=5) throw Object.assign(new ApiError(429,'DEPARTURES_DAILY_LIMIT'),{quota:snapshot(used)});
        const condition=doc?`currentDocument.updateTime=${encodeURIComponent(doc.updateTime)}`:'currentDocument.exists=false';
        const write=await fetcher(url+'?'+condition,{method:'PATCH',headers,body:JSON.stringify({fields:{used:{integerValue:String(used+1)}}}),signal:AbortSignal.timeout(5000)});
        if(write.ok) return snapshot(used+1);
        if(![409,412].includes(write.status)) throw new Error('write');
      }
      throw new Error('contention');
    } catch(error) {
      if(error instanceof ApiError) throw error;
      // Fail closed: never call the paid API without reserving the budget.
      throw new ApiError(503,'DEPARTURES_QUOTA_UNAVAILABLE');
    }
  }
  return {status:()=>access(false),consume:()=>access(true)};
}
