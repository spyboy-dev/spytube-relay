import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {spawn,execFile} from 'node:child_process';
const respCache=new Map(); const playlistCache=new Map();
const segMap=new Map(); const segCache=new Map(); const segIndex=new Map(); let segBytes=0;
const chains=new Map(); const resolveCache=new Map(); const refreshing=new Set(); const decoyAt=new Map(); const manifestCache=new Map();
// Persist segment map + streams cache so a relay restart does not break an
// active player's ?s= segment URLs or cold-start every title.
try{for(const line of fs.readFileSync(new URL('./segmap.jsonl',import.meta.url),'utf8').split('\n').slice(-250000)){if(!line)continue; const [id,target,ref,pl,idx]=JSON.parse(line); segMap.set(id,{target,ref,pl,idx}); if(pl!=null&&idx!=null)segIndex.set(pl+'|'+idx,id);}}catch(_){}
try{for(const [k,v] of JSON.parse(fs.readFileSync(new URL('./respcache.json',import.meta.url),'utf8'))) respCache.set(k,{at:v.at,ttl:v.ttl,headers:v.headers,body:Buffer.from(v.body,'base64')});}catch(_){}
function persistRespCache(){try{fs.writeFileSync(new URL('./respcache.json',import.meta.url),JSON.stringify([...respCache.entries()].slice(-200).map(([k,v])=>[k,{at:v.at,ttl:v.ttl,headers:v.headers,body:v.body.toString('base64')}])));}catch(_){}}
function shortUrl(target,ref,pl,idx){const id=crypto.createHash('sha1').update(target+'|'+ref).digest('hex').slice(0,16); const ex=segMap.get(id); if(ex){segMap.delete(id); segMap.set(id,ex);}else{segMap.set(id,{target,ref,pl,idx}); try{fs.appendFileSync(new URL('./segmap.jsonl',import.meta.url),JSON.stringify([id,target,ref,pl,idx])+'\n');}catch(_){}} if(pl!=null&&idx!=null)segIndex.set(pl+'|'+idx,id); while(segMap.size>250000)segMap.delete(segMap.keys().next().value); return '/api/play-proxy?s='+id;}
// Fallback chains: player JS marks a source good at MANIFEST_PARSED and never
// falls back on segment failure, and its sequential fallback walks every HLS
// language before direct rows. So fallback lives here: playlist, segment and
// direct requests transparently move to the next Hindi source on error/stall.
function innerUrl(s){const u=s.downloadUrl||s.url||''; if(u.startsWith('/api/')){try{return new URL('https://spytube.in'+u).searchParams.get('url')||'';}catch(_){return '';}} return u;}
function registerChains(sources){
  if(!Array.isArray(sources)||!sources.length)return;
  const cls=r=>(/mpd|dash/i.test(r.format||'')||/\.mpd(\?|$)|fgfdh\.alessiorizzo0127/i.test(r.url)?'mpd':(r.isHls?'hls':(/\.mkv(\?|$)/i.test(r.url)?'mkv':'direct')));
  const rows=sources.map(s=>({url:innerUrl(s),ref:(s.headers&&s.headers.Referer)||(['Dramachi','Stremio','Torrent'].includes(s.scraperName)?'':'https://nxsha.space/'),isHls:!!s.isHls,format:s.format||'',language:s.language||'',height:s.height||0,provider:s.scraperName||''})).filter(r=>/^https?:\/\//.test(r.url));
  rows.forEach(r=>r.cls=cls(r));
  const hindi=r=>/hindi/i.test(r.language);
  const pref=r=>r.height===720?0:r.height===480?1:r.height===1080?2:3;
  const ordered=[...rows].sort((a,b)=>(hindi(b)-hindi(a))||((b.isHls?1:0)-(a.isHls?1:0))||(pref(a)-pref(b)));
  for(const r of rows){
    const chain=[r,...ordered.filter(x=>x.url!==r.url&&x.cls===r.cls&&hindi(x)&&!/itsnitrox|tiktokcdn/i.test(x.url)),...ordered.filter(x=>x.url!==r.url&&x.cls===r.cls&&!hindi(x)&&!/itsnitrox|tiktokcdn/i.test(x.url))];
    const seen=new Set(); chains.set(r.url,chain.filter(x=>!seen.has(x.url)&&seen.add(x.url)).slice(0,4));
  }
}
for(const v of respCache.values()){try{registerChains(JSON.parse(v.body.toString()).sources);}catch(_){}}
async function fetchUp(target,ref,timeoutMs,range,method){
  const h={'User-Agent':'Mozilla/5.0','Accept':'*/*'};
  if(ref)h['Referer']=ref;
  try{h['Origin']=new URL(ref||target).origin;}catch(_){}
  if(range)h['Range']=range;
  // Timeout covers headers only; a direct file body streams far longer.
  const ctl=new AbortController(); const timer=setTimeout(()=>ctl.abort(),timeoutMs);
  try{const r=await fetch(target,{method:method||'GET',headers:h,redirect:'follow',signal:ctl.signal}); clearTimeout(timer); return r;}
  catch(e){clearTimeout(timer); throw e;}
}
const BAD=new Set([403,404,408,410,429,500,502,503,504]);
// Segment fetch dedupe + bounded prefetch concurrency: playlist warm used to
// fire 12-24 concurrent upstream fetches and the player's seg0 fetch then
// duplicated one of them, all competing with the segment that gates start.
const segInflight=new Map(); const prefetchQueue=[]; let prefetchActive=0;
const segCacheDir=new URL('./segcache/',import.meta.url);
try{fs.mkdirSync(segCacheDir,{recursive:true});
  const files=fs.readdirSync(segCacheDir).map(f=>({f,t:fs.statSync(new URL(f,segCacheDir)).mtimeMs})).sort((a,b)=>b.t-a.t);
  for(const {f} of files.slice(3000))try{fs.unlinkSync(new URL(f,segCacheDir));}catch(_){}}catch(_){}
function diskSeg(id){try{const b=fs.readFileSync(new URL(id,segCacheDir)); if(b.length)return{b,ct:'video/mp2t'};}catch(_){} return null;}
function storeSeg(id,got,idx){
  if(segCache.has(id))return;
  if(segBytes+got.b.length<=250*1024*1024){segCache.set(id,got);segBytes+=got.b.length;}
  // Persist early segments so a relay restart does not cold-start titles.
  if(idx!=null&&idx<24)fs.writeFile(new URL(id,segCacheDir),got.b,()=>{});
}
async function fetchSegShared(id){
  const c=segCache.get(id)||diskSeg(id); if(c){storeSeg(id,c,segMap.get(id)?.idx); return c;}
  if(segInflight.has(id))return segInflight.get(id);
  const e=segMap.get(id); if(!e)throw new Error('segment expired');
  const p=(async()=>{const got=await segmentBuf(e.target,e.ref); storeSeg(id,got,e.idx); return got;})();
  segInflight.set(id,p); try{return await p;}finally{segInflight.delete(id);}
}
function prefetchSeg(id){
  if(!segMap.has(id)||segCache.has(id)||segInflight.has(id)||prefetchQueue.includes(id))return;
  prefetchQueue.push(id); pumpPrefetch();
}
function pumpPrefetch(){
  while(prefetchActive<2&&prefetchQueue.length){ if(Date.now()-lastLiveSegAt<2000){setTimeout(pumpPrefetch,2000);return;}
    const id=prefetchQueue.shift(); prefetchActive++;
    fetchSegShared(id).catch(()=>{}).finally(()=>{prefetchActive--; pumpPrefetch();});
  }
}
import worker, { resolveLandingUrl } from './worker.mjs';
const port = Number(process.env.PORT || 8791);
const CORS={'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'Content-Range,Content-Length,Content-Type,Accept-Ranges','Cache-Control':'no-store'};
function sendBuf(res,status,buf,ct,extra){res.writeHead(status,{'Content-Type':ct||'application/octet-stream','Content-Length':buf.length,...CORS,...(extra||{})});return res.end(buf);}

// Direct segment route (2026-12-24 18:39 IST browser 0/4): tunnel segment
// delivery is the structural bottleneck. Wrapped CDN segment hosts send
// ACAO * and accept Range from spytube.in origin (verified img.fcxmb.com,
// img.hscow.com, limtx, finepulfe, NTX proxy worker), so the browser fetches
// segments direct and only streams+playlist cross the tunnel. Hosts not
// verified ACAO * stay on the relay proxy with segment fallback.
const DIRECT_SEG_HOST=/(^|\.)(fcxmb\.com|hscow\.com|limtx454mso\.com|finepulfe\.xyz|ibyteimg\.com)$|^proxy.alessiorizzo0127\.workers\.dev$/;
function directSegUrl(abs){
  try{
    const u=new URL(abs);
    const wrapped=u.searchParams.get('url');
    // Catflix segment.ts?audio=index:N selects the dubbed audio track
    // server-side. Unwrapping to the raw CDN segment drops that selection
    // and the file's default (English) audio plays under a Hindi label
    // (Deadpool/Wednesday 2026-12-26; Dune Hindi is a separate encode).
    // Audio-selected segments must stay relay-proxied.
    if(u.searchParams.has('audio'))return null;
    if(wrapped&&/^https?:\/\//.test(wrapped)&&DIRECT_SEG_HOST.test(new URL(wrapped).host))return wrapped;
    if(DIRECT_SEG_HOST.test(u.host))return abs;
  }catch(_){}
  return null;
}
let lastLiveSegAt=0;
async function playlistText(target,ref,force){
  const key=target+'|'+ref; const pc=playlistCache.get(key);
  if(Date.now()-(decoyAt.get(target)||0)<600000)throw new Error('decoy playlist segments (cached)');
  if(pc&&!force&&Date.now()-pc.at<1800000){
    // Cached playlist text references segment ids that segMap eviction may
    // have dropped (seg0 404 = player buffering forever). Re-register.
    if(pc.targets)pc.targets.forEach((t,i)=>{if(i<3||!directSegUrl(t))shortUrl(t,ref,target,i);});
    if(Date.now()-pc.at>120000&&!refreshing.has('pl:'+key)){refreshing.add('pl:'+key);
      playlistText(target,ref,true).catch(()=>{}).finally(()=>refreshing.delete('pl:'+key));}
    return pc;
  }
  const up=await fetchUp(target,ref,3500);
  if(!up.ok)throw new Error('playlist '+up.status);
  let text=await Promise.race([up.text(),new Promise((_,rej)=>setTimeout(()=>rej(new Error('playlist body timeout')),8000))]); let base=new URL(target);
  if(!text.includes('#EXTM3U'))throw new Error('not m3u8');
  if(text.includes('#EXT-X-STREAM-INF')){
    // Master playlist (limtx/itsnitrox): variant URL may embed extractor IP
    // or refuse browser origin, so resolve the <=720 variant server-side and
    // serve a media playlist; browser never fetches the variant itself.
    const vars=[]; const lines=text.split('\n');
    for(let i=0;i<lines.length;i++){ if(lines[i].startsWith('#EXT-X-STREAM-INF')){ const res=/RESOLUTION=(\d+)x(\d+)/.exec(lines[i]); const bw=/BANDWIDTH=(\d+)/.exec(lines[i]);
      const uri=(lines[i+1]||'').trim(); if(uri&&!uri.startsWith('#'))vars.push({h:res?+res[2]:0,bw:bw?+bw[1]:0,uri}); } }
    vars.sort((a,b)=>((a.h&&a.h<=720?0:1)-(b.h&&b.h<=720?0:1))||(Math.abs((a.h||720)-720)-Math.abs((b.h||720)-720))||(b.bw-a.bw));
    if(vars.length){ const vurl=new URL(vars[0].uri,base).href;
      const vup=await fetchUp(vurl,ref,4000); if(!vup.ok)throw new Error('variant '+vup.status);
      text=await Promise.race([vup.text(),new Promise((_,rej)=>setTimeout(()=>rej(new Error('variant body timeout')),8000))]);
      if(!text.includes('#EXTM3U')||text.includes('#EXT-X-STREAM-INF'))throw new Error('variant not media');
      base=new URL(vurl); }
  }
  let idx=-1; const targets=[];
  text=text.split('\n').map(line=>{const t=line.trim();if(!t)return line;
    if(t.startsWith('#'))return line.replace(/URI="([^"]+)"/g,(m,u)=>`URI="/api/play-proxy?url=${encodeURIComponent(new URL(u,base).href)}&ref=${encodeURIComponent(ref)}"`)
      .replace(/#EXTINF:(\d+\.\d{3})\d*/,'#EXTINF:$1');
    idx++; const abs=new URL(t,base).href; targets.push(abs); return idx<3?shortUrl(abs,ref,target,idx):(directSegUrl(abs)||shortUrl(abs,ref,target,idx));}).join('\n');
  // Decoy playlists (NTX/tiktokcdn): segments are 72B webp placeholders or
  // 404, player buffers forever walking them. Probe seg0 for suspect hosts
  // and fail fast so player fallback moves to a real source in ~1s.
  if(targets.length&&/itsnitrox|tiktokcdn/i.test(target+' '+targets[0])&&!text.includes('#EXT-X-MAP')){
    const seg0=directSegUrl(targets[0])||targets[0];
    const probe=await fetchUp(seg0,ref,2500,'bytes=0-65535').catch(()=>null);
    let ok=false;
    if(probe&&probe.ok){const b=Buffer.from(await probe.arrayBuffer().catch(()=>new ArrayBuffer(0)));
      ok=b.length>4096&&!(b.length<65536&&/image\/(webp|png|gif)/i.test(probe.headers.get('content-type')||''));}
    if(!ok){decoyAt.set(target,Date.now()); throw new Error('decoy playlist segments');}
  }
  const entry={at:Date.now(),text,segments:idx+1,targets};
  playlistCache.set(key,entry); if(playlistCache.size>100)playlistCache.delete(playlistCache.keys().next().value);
  const ids=[...text.matchAll(/s=([a-f0-9]{16})/g)].slice(0,6).map(m=>m[1]); ids.forEach(id=>prefetchSeg(id));
  return entry;
}
async function segmentBuf(target,ref){
  const up=await fetchUp(target,ref,8000);
  if(!up.ok)throw new Error('segment '+up.status);
  const b=Buffer.from(await Promise.race([up.arrayBuffer(),new Promise((_,rej)=>setTimeout(()=>rej(new Error('segment body timeout')),10000))]));
  if(!b.length)throw new Error('segment empty');
  return {b,ct:up.headers.get('content-type')||'video/mp2t'};
}

// Direct-only remux (2026-12-24 19:42 IST Mad Max Unable to play media):
// site player has hls.js only, no dash.js, and MPD rows are HEVC; MKV rows
// are matroska. Neither plays in browser at any speed. Relay remuxes /
// transcodes the best direct row to HLS with ffmpeg, cached on disk, and
// inserts it as a true HLS row (same provider/language/quality label).
const remuxJobs=new Map(); const remuxDead=new Map(); const remuxDir=new URL('./remux/',import.meta.url);
try{execFile('pkill',['-f','spytube-streams-relay/remux/.*/index.m3u8'],()=>{});}catch(_){}
try{fs.mkdirSync(remuxDir,{recursive:true});}catch(_){}
function remuxId(target){ // wrapper hosts rotate per extraction; cache by inner file
  let key=target; try{const u=new URL(target); const inner=u.searchParams.get('url'); if(inner)key=inner;}catch(_){}
  return crypto.createHash('sha1').update('v2-2s-'+key).digest('hex').slice(0,16);}
function probeCodecs(target,ref){
  return new Promise(resolve=>{
    execFile('ffprobe',['-v','error','-headers','Referer: '+(ref||'https://nxsha.space/')+'\r\nUser-Agent: Mozilla/5.0\r\n','-show_entries','stream=index,codec_name,codec_type,height,pix_fmt,color_transfer,color_primaries:stream_tags=language,title','-of','json',target],
      {timeout:15000},(e,out)=>{ try{resolve(JSON.parse(out).streams||[]);}catch(_){resolve([]);} });
  });
}

// DASH remux: ffmpeg dash demuxer does not propagate Referer to fragment
// requests from a local manifest (403), and manifest fetch through the
// egress proxy truncates. Fetch manifest + init/media segments ourselves
// (Referer set), pipe video/audio fMP4 into ffmpeg on fd 3/4.
async function dashFeed(job,target,ref){
  let manifest='';
  for(let i=0;i<3&&!manifest.includes('</MPD>');i++){
    try{const r=await fetchUp(target,ref,10000); if(r.ok)manifest=await r.text();}catch(_){}
  }
  if(!manifest.includes('</MPD>'))throw new Error('dash manifest incomplete');
  const durM=/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S"/.exec(manifest);
  const duration=durM?((+durM[1]||0)*3600+(+durM[2]||0)*60+parseFloat(durM[3])):0;
  const sets=[...manifest.matchAll(/<AdaptationSet[^>]*contentType="(video|audio)"[^>]*>([\s\S]*?)<\/AdaptationSet>/g)];
  const parseSet=(kind)=>{
    const set=sets.find(x=>x[1]===kind); if(!set)return null;
    const tpl=/<SegmentTemplate[^>]*>/.exec(set[2])?.[0]||'';
    const attr=(n)=>new RegExp(n+'="([^"]+)"').exec(tpl)?.[1]||'';
    const reps=[...set[2].matchAll(/<Representation[^>]*>/g)].map(m=>{
      const a=n=>new RegExp(n+'="([^"]+)"').exec(m[0])?.[1]||'';
      return {id:a('id'),codecs:a('codecs'),height:+a('height')||0,bandwidth:+a('bandwidth')||0};
    });
    return {init:attr('initialization'),media:attr('media'),timescale:+attr('timescale')||1,
      segDur:+attr('duration')||0,start:+attr('startNumber')||1,reps};
  };
  const vs=parseSet('video'), as=parseSet('audio');
  if(!vs||!vs.reps.length)throw new Error('dash no video');
  const vrep=[...vs.reps].sort((a,b)=>((a.height&&a.height<=720?0:1)-(b.height&&b.height<=720?0:1))||(b.height-a.height))[0];
  const arep=as?.reps?.[0];
  job.vcodec=vrep.codecs; job.copy=/^avc1/.test(vrep.codecs);
  const segUrl=(tpl,rep,n)=>tpl.replace(/\$RepresentationID\$/g,rep.id)
    .replace(/\$Number%0(\d+)d\$/g,(m,w)=>String(n).padStart(+w,'0')).replace(/\$Number\$/g,String(n))
    .replace(/&amp;/g,'&');
  const feed=async(set,rep,fd)=>{
    if(!set||!rep){try{job.proc.stdio[fd].end();}catch(_){} return;}
    const count=set.segDur&&duration?Math.ceil(duration/(set.segDur/set.timescale)):100000;
    const urls=[segUrl(set.init,rep,set.start)];
    for(let n=set.start;n<set.start+count;n++)urls.push(segUrl(set.media,rep,n));
    for(const u of urls){
      if(job.done!=null)break;
      let ok=false;
      for(let i=0;i<3&&!ok;i++){
        try{const r=await fetchUp(u,ref,15000); if(!r.ok)throw new Error('dash seg '+r.status);
          const b=Buffer.from(await r.arrayBuffer()); if(!b.length)throw new Error('dash seg empty');
          if(!job.proc.stdio[fd].write(b))await new Promise(res=>{job.proc.stdio[fd].once('drain',res); job.proc.once('exit',res);});
          ok=true;
        }catch(e){job.err=String(e&&e.message||e); await sleep(500);}
      }
      if(!ok)break;
    }
    try{job.proc.stdio[fd].end();}catch(_){}
  };
  await Promise.all([feed(vs,vrep,3),feed(as,arep,4)]);
}

async function headProbe(target,ref){
  // ffprobe on the URL seeks to matroska cues at EOF and hangs on trickle
  // hosts. Probe a ranged head instead: tracks/codecs live in the header.
  try{
    const r=await fetchUp(target,ref,8000,'bytes=0-1572863');
    if(!r.ok)return [];
    const b=Buffer.from(await r.arrayBuffer());
    const tmp='/tmp/remux-probe-'+remuxId(target);
    fs.writeFileSync(tmp,b);
    const streams=await new Promise(resolve=>execFile('ffprobe',['-v','error','-show_entries','stream=index,codec_name,codec_type,height,pix_fmt,color_transfer,color_primaries:stream_tags=language,title','-of','json',tmp],{timeout:8000},(e,out)=>{try{resolve(JSON.parse(out).streams||[]);}catch(_){resolve([]);}}));
    try{fs.unlinkSync(tmp);}catch(_){}
    return streams;
  }catch(_){return [];}
}
async function startRemux(target,ref,warm,lang='Hindi'){
  const id=remuxId(target); let job=remuxJobs.get(id);
  if(job){job.at=Date.now(); return job;}
  if(Date.now()-(remuxDead.get(id)||0)<600000&&!fs.existsSync(new URL(id+'/seg0.ts',remuxDir)))
    return {id,target,ref,dir:new URL(id+'/',remuxDir),at:Date.now(),proc:null,err:'dead mirror (cached)',done:-1,warm:!!warm};
  const dir=new URL(id+'/',remuxDir); fs.mkdirSync(dir,{recursive:true});
  job={id,target,ref,dir,at:Date.now(),proc:null,err:'',warm:!!warm}; remuxJobs.set(id,job);
  try{fs.writeFileSync(new URL('meta.json',dir),JSON.stringify({target,ref}));}catch(_){}
  if(!warm){for(const j of remuxJobs.values())if(j!==job&&j.warm&&j.proc&&j.done==null){try{j.proc.kill();}catch(_){} j.done=-2; remuxJobs.delete(j.id); console.log(new Date().toISOString(),'remux warm preempted by live',j.id);}}
  // Cap concurrent ffmpeg: uncapped warm remux across titles drove load 39.
  // Hard cap ALL ffmpeg spawns incl seg0-cached resumes: 2026-12-26 live cap
  // waited 25s then spawned anyway, 15+ transcodes, load 55, relay health dead.
  {const t0=Date.now(); const cap=warm?1:3, waitMs=warm?2000:8000;
    const active=()=>[...remuxJobs.values()].filter(j=>j!==job&&j.proc&&j.done==null).length;
    while(active()>=cap&&Date.now()-t0<waitMs)await sleep(300);
    if(active()>=cap){job.done=-3; job.err='remux busy shed'; remuxJobs.delete(id); console.log(new Date().toISOString(),'remux shed busy',id,'warm',!!warm); return job;}}
  const isDash=/\.mpd(\?|$)|fgfdh\.alessiorizzo0127/i.test(target);
  let streams=[], headBuf=null, headReader=null;
  if(!isDash){
    try{
      const r=await fetchUp(target,ref,target.includes('torrentfile=')?60000:12000);
      if(!r.ok||!r.body)throw new Error('remux upstream '+r.status);
      headReader=r.body.getReader(); const chunks=[]; let got=0; const t0=Date.now();
      while(got<262144&&Date.now()-t0<2500){const{done,value}=await headReader.read(); if(done)break; chunks.push(Buffer.from(value)); got+=value.length;}
      headBuf=Buffer.concat(chunks);
      const tmp='/tmp/remux-probe-'+id; fs.writeFileSync(tmp,headBuf);
      streams=await new Promise(resolve=>execFile('ffprobe',['-v','error','-show_entries','stream=index,codec_name,codec_type,height,pix_fmt,color_transfer,color_primaries:stream_tags=language,title','-of','json',tmp],{timeout:4000},(e,out)=>{try{resolve(JSON.parse(out).streams||[]);}catch(_){resolve([]);}}));
      try{fs.unlinkSync(tmp);}catch(_){}
    }catch(e){job.err=String(e&&e.message||e);}
    if(!streams.length){job.done=-1; job.err+=' head probe empty (dead mirror)'; remuxDead.set(id,Date.now()); remuxJobs.delete(id);
      try{await headReader?.cancel();}catch(_){} return job;}
  }
  const v=streams.find(x=>x.codec_type==='video');
  const audios=streams.filter(x=>x.codec_type==='audio');
  const langCode={hindi:'hin',english:'eng',tamil:'tam',telugu:'tel',malayalam:'mal',kannada:'kan',bengali:'ben',marathi:'mar',punjabi:'pan',korean:'kor',japanese:'jpn'}[String(lang||'Hindi').toLowerCase()]||'hin';
  const a=audios.find(x=>new RegExp(langCode,'i').test(x.tags?.language||'')||new RegExp(String(lang||'Hindi'),'i').test(x.tags?.title||''))||audios.find(x=>/hin/i.test(x.tags?.language||''))||audios.find(x=>x.codec_name==='aac')||audios[0];
  const aIdx=a?audios.indexOf(a):0;
  const copy=false; const acopy=false; // always transcode: copy gave 4.5-10.9s segs, TARGETDURATION 11, seg0 start 1.484s
  const args=['-hide_banner','-loglevel','error'];
  if(isDash)args.push('-i','pipe:3','-i','pipe:4','-map','0:v:0','-map','1:a:0');
  else{args.push('-i','pipe:0'); // sequential pipe: ffmpeg URL input seeks and dies on trickle hosts
    args.push('-map','0:v:0');
    if(a||!streams.length)args.push('-map','0:a:'+aIdx);}
  const isHdr=/smpte2084|arib-std-b67|bt2020/i.test((v?.color_transfer||'')+' '+(v?.color_primaries||''))||/p10|10le|10be/.test(v?.pix_fmt||'');
  const vf=isHdr?"scale=-2:'min(720,ih)':flags=fast_bilinear,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p":"scale=-2:'min(720,ih)':flags=fast_bilinear,format=yuv420p";
  args.push('-threads','2','-filter_threads','1','-c:v','libx264','-preset','ultrafast','-tune','zerolatency','-crf','26','-maxrate','1600k','-bufsize','3200k','-vf',vf,'-g','48','-keyint_min','48','-sc_threshold','0');
  args.push('-c:a','aac','-b:a','96k','-ac','2','-af','aresample=async=1:first_pts=0');
  args.push('-avoid_negative_ts','make_zero','-output_ts_offset','0','-muxdelay','0','-muxpreload','0');
  args.push('-f','hls','-hls_time','2','-hls_list_size','0','-hls_playlist_type','event','-hls_flags','independent_segments',
    '-hls_segment_filename',new URL('seg%d.ts',dir).pathname,new URL('index.m3u8',dir).pathname);
  job.copy=!!copy; job.vcodec=v?.codec_name||'?';
  job.proc=spawn('ffmpeg',args,{stdio:['pipe','ignore','pipe','pipe','pipe']});
  job.proc.stderr.on('data',d=>{job.err=(job.err+d).slice(-500);});
  job.proc.on('exit',c=>{job.done=c; if(c!==0){remuxJobs.delete(id); if(!fs.existsSync(new URL('seg0.ts',dir)))remuxDead.set(id,Date.now());} console.log(new Date().toISOString(),'remux exit',id,c,job.err.slice(-200));});
  console.log(new Date().toISOString(),'remux start',id,job.vcodec,copy?'copy':'transcode',target.slice(0,80));
  if(isDash){ try{job.proc.stdin.end();}catch(_){} dashFeed(job,target,ref).catch(e=>{job.err+=String(e&&e.message||e); try{job.proc.kill();}catch(_){}}); }
  else{
    (async()=>{ try{
      const reader=headReader;
      if(headBuf&&headBuf.length&&!job.proc.stdin.write(headBuf))await new Promise(res=>{job.proc.stdin.once('drain',res); job.proc.once('exit',res);});
      while(true){const{done,value}=await reader.read(); if(done)break;
        if(job.done!=null){try{await reader.cancel();}catch(_){} break;}
        if(!job.proc.stdin.write(Buffer.from(value)))await new Promise(res=>{job.proc.stdin.once('drain',res); job.proc.once('exit',res);});
      }
    }catch(e){job.err+=String(e&&e.message||e);} try{job.proc.stdin.end();}catch(_){} })();
  }
  return job;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function serveRemux(req,res,url){
  const ref=url.searchParams.has('ref')?url.searchParams.get('ref'):'https://nxsha.space/';
  const warm=req.headers['x-spy-warm']==='1'; const exact=url.searchParams.get('exact')==='1'; const lang=url.searchParams.get('lang')||'Hindi';
  let target=url.searchParams.get('url');
  const idParam=url.searchParams.get('id');
  if(!target&&idParam&&/^[a-f0-9]{16}$/.test(idParam)){
    try{const meta=JSON.parse(fs.readFileSync(new URL(idParam+'/meta.json',remuxDir),'utf8')); target=meta.target;}catch(_){}
  }
  if(!target||!/^https?:\/\//.test(target)){res.writeHead(400,{'Content-Type':'application/json',...CORS});return res.end('{"error":"bad url"}');}
  const seg=url.searchParams.get('seg');
  if(seg==null){
    const did=remuxId(target); const dpl=new URL(did+'/index.m3u8',remuxDir);
    try{const text=fs.readFileSync(dpl,'utf8');
      if(text.includes('seg0.ts')){ startRemux(target,ref,warm,lang).catch(()=>{});
        const out=text.replace(/seg(\d+)\.ts/g,(m,n)=>'/api/play-proxy?remux=1&seg='+n+'&id='+did);
        const outH={'Content-Type':'application/vnd.apple.mpegurl',...CORS,'x-spy-relay':'vm-remux-cache'};
        if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(out); outH['Content-Encoding']='gzip'; outH['Content-Length']=gz.length; res.writeHead(200,outH); return res.end(gz);}
        res.writeHead(200,outH); return res.end(out); }
    }catch(_){}
  }
  if(seg!=null){
    const n=parseInt(seg,10); const job=await startRemux(target,ref,warm,lang); job.at=Date.now();
    const file=new URL('seg'+n+'.ts',job.dir); const plFile=new URL('index.m3u8',job.dir);
    // Only serve a segment once the playlist lists it: ffmpeg appends to the
    // open segment file, and a partial TS handed to hls.js decodes as black.
    for(let i=0;i<60;i++){
      let listed=false; try{listed=fs.readFileSync(plFile,'utf8').includes('seg'+n+'.ts');}catch(_){}
      if(listed||job.done===0){ try{const b=fs.readFileSync(file); if(b.length>1024)return sendBuf(res,200,b,'video/mp2t',{'x-spy-relay':'render-remux','Accept-Ranges':'bytes','Cache-Control':'public, max-age=86400'});}catch(_){} }
      if(job.done!=null&&job.done!==0)break; await sleep(250); }
    res.writeHead(502,{'Content-Type':'application/json',...CORS});return res.end('{"error":"remux segment unavailable"}');
  }
  const chain=(chains.get(target)||[]).map(c=>c.url).filter(u=>u&&u!==target);
  const candidates=exact?[target]:[target,...url.searchParams.getAll('alt'),...chain].filter((u,i,a)=>a.indexOf(u)===i).slice(0,5);
  const jobs=[];
  const tryServe=(cjob)=>{
    try{const text=fs.readFileSync(new URL('index.m3u8',cjob.dir),'utf8');
      if(text.includes('seg0.ts')){ const out=text.replace(/seg(\d+)\.ts/g,(m,n)=>'/api/play-proxy?remux=1&seg='+n+'&id='+cjob.id);
        const outH={'Content-Type':'application/vnd.apple.mpegurl',...CORS,'x-spy-relay':'render-remux'};
        if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(out); outH['Content-Encoding']='gzip'; outH['Content-Length']=gz.length; res.writeHead(200,outH); res.end(gz);}
        else{res.writeHead(200,outH); res.end(out);}
        return true; }
    }catch(_){}
    return false;
  };
  for(let ci=0;ci<candidates.length;ci++){
    const cjob=await startRemux(candidates[ci],ref,warm,lang); cjob.at=Date.now(); jobs.push(cjob);
    if(cjob.done===-3)break;
    // Race: give this candidate 3s to seg0, then start the next mirror in
    // parallel (live cap 2) instead of serial 10s waits on a dead mirror.
    const waitUntil=Date.now()+(ci<candidates.length-1?3000:(exact?25000:10000));
    while(Date.now()<waitUntil){
      for(const j of jobs)if(tryServe(j))return;
      if(jobs.every(j=>j.done!=null&&j.done!==0))break;
      await sleep(250);
    }
    for(const j of jobs)if(tryServe(j))return;
    if(jobs.every(j=>j.done!=null&&j.done!==0)&&ci>=candidates.length-1)break;
    if(ci<candidates.length-1)console.log(new Date().toISOString(),'remux fallback ->',candidates[ci+1].slice(0,60));
  }
  for(const j of jobs)if(tryServe(j))return;
  res.writeHead(502,{'Content-Type':'application/json',...CORS});return res.end('{"error":"remux unavailable"}');
}
setInterval(()=>{const now=Date.now(); for(const [id,job] of remuxJobs){ if(job.proc&&job.done==null&&now-job.at>180000){ try{job.proc.kill();}catch(_){} remuxJobs.delete(id); console.log(new Date().toISOString(),'remux idle kill',id);} else if(now-job.at>1800000){ try{job.proc?.kill();}catch(_){} remuxJobs.delete(id);} }},300000);
// Insert remux HLS row when no known-height good-host Hindi HLS exists
// (direct-only titles, or Hindi only as MPD/MKV). Full original list kept.
function transformPayload(body){
  try{
    const j=JSON.parse(body.toString()); let src=j.sources;
    if(!Array.isArray(src)||!src.length)return body;
    // MovieBox CDN 429s datacenter IPs (VM and CF edge both verified
    // 2026-12-26) but sends ACAO *, so rows stay browser-direct: the
    // visitor's residential IP is the only route that can play them.
    // Wrapping in play-proxy would force a datacenter IP and break them.
    // Reorder on serve so stale cached lists also get Hindi-contiguous order:
    // Hindi HLS, Hindi direct, other HLS, other direct (full list kept).
    const isH=x=>/hindi/i.test(x.language||'')||/hindi|hin/i.test(x.rawLabel||'');
    const grp=x=>(isH(x)?0:2)+(x.isHls?0:1);
    // Exact same file once: union-merge cache grew Deadpool to 246 rows with
    // 28 exact-inner duplicates. Different mirrors/sources stay separate.
    // Landing/expired repair on serve (stale union cache holds rows
    // extracted hours ago): wrap raw HubCloud-family landing rows in
    // play-proxy so the edge resolves them at tap, and drop presigned
    // rows already expired with no landing to refresh from. Rows with
    // a landing stay; the edge re-resolves when the signature dies.
    const LANDING=/^(?:[^.]+\.)?(?:hubcloud\.[a-z]+|hubdrive\.[a-z]+|hubcdn\.[a-z]+|greenmotors\.[a-z]+|gamerxyt\.com)$/i;
    const isLand=u=>{try{return LANDING.test(new URL(u).hostname);}catch(_){return false;}};
    const expMs=u=>{try{const q=new URL(u).searchParams;const d=q.get('X-Amz-Date'),e=+q.get('X-Amz-Expires');
      if(!d||!e)return 0;const m=/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(d);if(!m)return 0;
      return Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6])+e*1000;}catch(_){return 0;}};
    const landingOf=x=>{try{return new URL('https://spytube.in'+(x.url||'')).searchParams.get('landing')||'';}catch(_){return '';}};
    for(const x of src){ const inn=innerUrl(x);
      if(isLand(inn)&&!(x.url||'').startsWith('/api/play-proxy'))
        x.url='/api/play-proxy?url='+encodeURIComponent(inn)+'&ref='+encodeURIComponent(['Dramachi','Stremio','Torrent'].includes(x.scraperName)?'':'https://nxsha.space/');
    }
    src=src.filter(x=>{ const inn=innerUrl(x); const land=landingOf(x);
      try{ if(/^hubdrive\./i.test(new URL(inn).hostname)&&!/hubcloud\./i.test(land))return false; }catch(_){}
      if(isLand(inn))return true;
      // Stale HDHub4U baked tokens, no landing: googleusercontent 404
      // (creator-IP bound), ZipDisk workers.dev Drive quota 403.
      if(x.scraperName==='HDHub4U'&&!land&&/googleusercontent\.com|\.workers\.dev/i.test(inn))return false;
      const e=expMs(inn); return !(e&&e<Date.now()+120000&&!land); });
    // Fresh signature wins dedupe over an expiring copy of the same file.
    src=[...src].sort((a,b)=>((expMs(innerUrl(a))&&expMs(innerUrl(a))<Date.now()+1800000)?1:0)-((expMs(innerUrl(b))&&expMs(innerUrl(b))<Date.now()+1800000)?1:0));
    // Same file, several mirrors (FSL presigned R2 + HubCloud/HubDrive
    // landing): the landing is the durable copy, the presigned URL
    // expires and its long signed query is fragile. Frontend dedupe
    // already collapses these to one row; make that row the landing.
    const sizeOf=x=>{const m=/\b(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(x.size||x.language||x.rawLabel||'');
      return m?Math.round(parseFloat(m[1])*(m[2].toUpperCase()==='GB'?1024:1)*10)/10:0;};
    const rankOf=x=>isLand(innerUrl(x))?0:(landingOf(x)?1:2);
    const groupAt=new Map(); const grouped=[];
    for(const x of src){
      const sz=sizeOf(x);
      const gk=(['4KHDHub','HDHub4U','Stremio'].includes(x.scraperName)&&sz&&x.height)?x.scraperName+'|'+x.height+'|'+sz:null;
      if(!gk){grouped.push(x);continue;}
      if(!groupAt.has(gk)){groupAt.set(gk,grouped.length);grouped.push(x);}
      else if(rankOf(x)<rankOf(grouped[groupAt.get(gk)]))grouped[groupAt.get(gk)]=x;
    }
    src=grouped;
    // Presigned URLs must not ride in the browser->edge query string:
    // requests carrying X-Amz-Signature in the query hang (verified
    // 2026-12-26, dummy signature too) while the same file via a short
    // landing URL serves 206. Register the direct URL server-side
    // (segMap, persisted) and hand the browser a short ?f=<id> row;
    // the edge swaps id->direct via relay metadata, bytes stay edge.
    for(const x of src){ const inn=innerUrl(x);
      if(/X-Amz-Signature=/.test(inn)&&(x.url||'').startsWith('/api/play-proxy')){
        const ref=['Dramachi','Stremio','Torrent'].includes(x.scraperName)?'':'https://nxsha.space/';
        const id=shortUrl(inn,ref).split('s=')[1];
        const land=landingOf(x);
        x.url='/api/play-proxy?f='+id+(land?'&landing='+encodeURIComponent(land):'');
      }
    }
    const seenFile=new Set();
    src=src.filter(x=>{ const inn=innerUrl(x); const k=/^magnet:/.test(inn)?inn:(inn?inn.split('?')[0]:(x.url||'')); if(!k||seenFile.has(k))return false; seenFile.add(k); return true; });
    src=[...src].sort((a,b)=>grp(a)-grp(b)); j.sources=src; j.primarySource=src[0];
    src=src.filter(x=>x.rawLabel!=='remux'); j.sources=src; j.primarySource=src[0]; return Buffer.from(JSON.stringify(j)); // no VM playback: never insert remux row
    const goodHls=src.some(x=>x.isHls&&x.height>0&&/hindi/i.test(x.language||'')&&!/itsnitrox|fgfdh\.alessiorizzo0127|limtx/i.test(x.downloadUrl||x.url||'')); // limtx height-0 Hindi URLs expire/IP-bind (404 live), remux primary then
    const anyGoodHls=src.some(x=>x.isHls&&x.height>0&&!/itsnitrox|fgfdh\.alessiorizzo0127/i.test(x.downloadUrl||x.url||''));
    if(goodHls)return Buffer.from(JSON.stringify(j));
    const direct=src.filter(x=>(!x.isHls||/fgfdh\.alessiorizzo0127|\.mpd(\?|$)/i.test(x.downloadUrl||x.url||''))&&!/\.m3u8|getm3u8|master\.txt/i.test(x.downloadUrl||x.url||''));
    if(!direct.length)return Buffer.from(JSON.stringify(j));
    if(anyGoodHls&&!direct.some(x=>/hindi/i.test(x.language||'')))return Buffer.from(JSON.stringify(j));
    const cont=x=>/mpd|dash/i.test(x.format||'')?2:(/mkv/i.test(x.format||'')?1:0); // MKV h264 copy-remux beats HEVC MPD transcode
    const cand=[...direct].sort((a,b)=>{
      const ah=/hindi/i.test(a.language||''),bh=/hindi/i.test(b.language||'');
      if(ah!==bh)return ah?-1:1;
      if(cont(a)!==cont(b))return cont(a)-cont(b);
      const ao=/original|english/i.test(a.language||''),bo=/original|english/i.test(b.language||'');
      if(ao!==bo)return ao?-1:1;
      const hp=x=>x.height===720?0:x.height===480?1:x.height===1080?2:3;
      return hp(a)-hp(b);
    })[0];
    const inner=innerUrl(cand); if(!/^https?:\/\//.test(inner))return Buffer.from(JSON.stringify(j));
    const candHindi=/hindi/i.test(cand.language||'');
    const sortedDirect=[...direct].filter(d=>!candHindi||/hindi/i.test(d.language||'')).sort((a,b)=>{const ah=/hindi/i.test(a.language||''),bh=/hindi/i.test(b.language||''); if(ah!==bh)return ah?-1:1; return cont(a)-cont(b);});
    const alts=[]; const seenInner=new Set([inner]);
    for(const d of sortedDirect){const di=innerUrl(d); if(/^https?:\/\//.test(di)&&!seenInner.has(di)){seenInner.add(di); alts.push(di); if(alts.length>=3)break;}}
    const row={...cand,id:'remux-'+remuxId(inner),url:'/api/play-proxy?remux=1&url='+encodeURIComponent(inner)+alts.map(a=>'&alt='+encodeURIComponent(a)).join('')+'&ref='+encodeURIComponent((cand.headers&&cand.headers.Referer)||(['Dramachi','Stremio','Torrent'].includes(cand.scraperName)?'':'https://nxsha.space/')),
      isHls:true,format:'HLS',rawLabel:'remux'};
    j.sources=[row,...src]; j.primarySource=row;
    return Buffer.from(JSON.stringify(j));
  }catch(_){return body;}
}

// Torrent web playback: cache-only. WebTorrent fetches pieces into
// remux/torrent-cache/<hash>, the largest video file is exposed on a
// local range endpoint and fed through the existing ffmpeg remux to
// browser HLS. Cap 2 torrents, idle destroy + cache delete after 180s,
// never a Downloads entry.
const torrentJobs=new Map();
// UDP is blocked on this VM (Operation not permitted) and webtorrent 2.8.5
// crashes parsing any magnet (uint8-util arr2hex on string infoHash), which
// masqueraded as metadata timeout. Pinned webtorrent 1.9.7, DHT/tracker off,
// peers discovered by curl HTTP-tracker announce (node fetch queues behind
// the egress proxy; curl answers in ~2s) and added with addPeer. Peer TCP
// egress is also blocked on this VM, so playback still needs a relay host
// with torrent egress; the route now fails honestly instead of crashing.
const TORRENT_TRACKERS=['http://tracker.opentrackr.org:1337/announce','http://tracker.internetwarriors.net:1337/announce','http://open.tracker.cl:1337/announce','http://tracker.tryhackx.org:6969/announce'];
function torrentPeers(hash){
  const enc=[...Buffer.from(hash,'hex')].map(b=>'%'+b.toString(16).padStart(2,'0')).join('');
  const q='info_hash='+enc+'&peer_id=-SP0001-123456789012&port=6881&uploaded=0&downloaded=0&left=1000000&compact=1&event=started&numwant=80';
  return Promise.all(TORRENT_TRACKERS.map(tr=>new Promise(resolve=>{
    execFile('curl',['-s','-m','10',tr+'?'+q],{encoding:'buffer',maxBuffer:1048576},(e,stdout)=>{
      const peers=[]; try{ const i=stdout.indexOf('5:peers'); if(i>=0){ const rest=stdout.slice(i+7); const colon=rest.indexOf(58); const len=parseInt(rest.slice(0,colon).toString()); const p=rest.slice(colon+1,colon+1+len);
        for(let k=0;k+6<=p.length;k+=6)peers.push(p[k]+'.'+p[k+1]+'.'+p[k+2]+'.'+p[k+3]+':'+p.readUInt16BE(k+4)); } }catch(_){}
      resolve(peers);
    });
  }))).then(lists=>[...new Set(lists.flat())]);
}
async function getTorrent(hash,dn){
  let job=torrentJobs.get(hash);
  if(job){job.at=Date.now(); return job.promise;}
  if(torrentJobs.size>=2)throw new Error('torrent busy');
  job={at:Date.now(),client:null,torrent:null,file:null};
  job.promise=(async()=>{
    const {default:WebTorrent}=await import('webtorrent');
    const client=new WebTorrent({maxConns:80,dht:false,lsd:false,tracker:false}); job.client=client;
    const dir=new URL('./remux/torrent-cache/'+hash+'/',import.meta.url); fs.mkdirSync(dir,{recursive:true}); job.dir=dir;
    const peers=await torrentPeers(hash);
    console.log(new Date().toISOString(),'torrent peers',hash,peers.length);
    const torrent=await new Promise((resolve,reject)=>{
      const t=client.add('magnet:?xt=urn:btih:'+hash,{path:dir.pathname},()=>resolve(t));
      t.on('error',reject);
      for(const p of peers)try{t.addPeer(p);}catch(_){}
      setTimeout(()=>reject(new Error('torrent metadata timeout peers='+peers.length)),45000);
    });
    job.torrent=torrent;
    torrent.deselect(0,torrent.pieces.length-1,false);
    const file=torrent.files.filter(f=>/\.(mp4|mkv|webm|avi|mov)$/i.test(f.name)).sort((a,b)=>b.length-a.length)[0];
    if(!file)throw new Error('torrent no video file');
    job.file=file; file.select();
    console.log(new Date().toISOString(),'torrent ready',hash,file.name,file.length,'peers',torrent.numPeers);
    return job;
  })();
  job.promise.catch(()=>{torrentJobs.delete(hash); try{job.client?.destroy();}catch(_){}});
  torrentJobs.set(hash,job);
  return job.promise;
}
setInterval(()=>{const now=Date.now(); for(const [hash,job] of torrentJobs){ if(now-job.at>180000){ torrentJobs.delete(hash); try{job.client?.destroy();}catch(_){} try{if(job.dir)fs.rmSync(job.dir,{recursive:true,force:true});}catch(_){} console.log(new Date().toISOString(),'torrent idle destroy',hash);} }},60000);
async function serveTorrent(req,res,url){
  const hash=(url.searchParams.get('torrent')||'').toLowerCase();
  if(!/^[a-f0-9]{40}$/.test(hash)){res.writeHead(400,{'Content-Type':'application/json',...CORS});return res.end('{"error":"bad torrent"}');}
  try{ await getTorrent(hash,url.searchParams.get('dn')||''); }
  catch(e){ console.log(new Date().toISOString(),'torrent error',hash,String(e&&e.message||e));
    res.writeHead(502,{'Content-Type':'application/json',...CORS});return res.end('{"error":"torrent unavailable"}'); }
  // Feed the local torrent file endpoint through ffmpeg remux to HLS.
  const local='http://127.0.0.1:'+port+'/api/play-proxy?torrentfile='+hash+'&dn='+encodeURIComponent(url.searchParams.get('dn')||'');
  const remuxUrl=new URL(url.toString()); remuxUrl.searchParams.set('remux','1'); remuxUrl.searchParams.set('url',local);
  return serveRemux(req,res,remuxUrl);
}
async function serveTorrentFile(req,res,url){
  const hash=(url.searchParams.get('torrentfile')||'').toLowerCase();
  if(!/^[a-f0-9]{40}$/.test(hash)){res.writeHead(400,{'Content-Type':'application/json',...CORS});return res.end('{"error":"bad torrent"}');}
  try{
    const job=await getTorrent(hash,url.searchParams.get('dn')||''); job.at=Date.now();
    const file=job.file; const total=file.length;
    const rm=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
    const start=rm?+rm[1]:0; const end=rm&&rm[2]?Math.min(+rm[2],total-1):total-1;
    if(start>total-1){res.writeHead(416,{'Content-Range':'bytes */'+total,...CORS});return res.end();}
    res.writeHead(rm?206:200,{'Content-Type':'video/x-matroska','Content-Length':end-start+1,'Accept-Ranges':'bytes',...(rm?{'Content-Range':`bytes ${start}-${end}/${total}`}:{}),...CORS,'x-spy-relay':'vm-torrent'});
    if(req.method==='HEAD')return res.end();
    const stream=file.createReadStream({start,end});
    req.on('close',()=>{try{stream.destroy();}catch(_){}});
    stream.on('error',()=>{try{res.destroy();}catch(_){}});
    stream.pipe(res);
  }catch(e){ console.log(new Date().toISOString(),'torrent error',hash,String(e&&e.message||e));
    if(!res.headersSent){res.writeHead(502,{'Content-Type':'application/json',...CORS});res.end('{"error":"torrent unavailable"}');} }
}
async function streamProxy(req,res,url){
  let target=url.searchParams.get('url'); let ref=url.searchParams.get('ref')||''; const sid=url.searchParams.get('s');
  if(url.searchParams.get('torrentfile'))return serveTorrentFile(req,res,url);
  if(url.searchParams.get('torrent'))return serveTorrent(req,res,url);
  if(url.searchParams.get('remux'))return serveRemux(req,res,url);
  if(req.method==='OPTIONS'){res.writeHead(204,{...CORS,'Access-Control-Allow-Methods':'GET,HEAD,OPTIONS','Access-Control-Allow-Headers':'Range,Content-Type'});return res.end();}
  if(sid){ lastLiveSegAt=Date.now();
    const e=segMap.get(sid);
    const c=segCache.get(sid)||diskSeg(sid);
    if(c&&req.method!=='HEAD'){storeSeg(sid,c,e?.idx);
      // Range support lets the zone worker stripe one segment across the
      // tunnel pool in parallel instead of one throttled tunnel serially.
      const rm=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
      if(rm){const start=+rm[1]; const end=rm[2]?Math.min(+rm[2],c.b.length-1):c.b.length-1;
        if(start>c.b.length-1){res.writeHead(416,{'Content-Range':'bytes */'+c.b.length,...CORS});return res.end();}
        const part=c.b.subarray(start,end+1);
        res.writeHead(206,{'Content-Type':c.ct,'Content-Length':part.length,'Content-Range':`bytes ${start}-${end}/${c.b.length}`,'Accept-Ranges':'bytes',...CORS,'x-spy-relay':'render-cache'});return res.end(part);}
      return sendBuf(res,200,c.b,c.ct,{'x-spy-relay':'render-cache','Accept-Ranges':'bytes'});}
    if(!e){res.writeHead(404,{'Content-Type':'application/json',...CORS});return res.end('{"error":"segment expired"}');}
    // Prefetch ahead so the tunnel never waits on upstream mid-playback.
    if(e.pl!=null&&e.idx!=null)for(let k=1;k<=3;k++){const nid=segIndex.get(e.pl+'|'+(e.idx+k)); if(nid)prefetchSeg(nid);}
    const segT0=Date.now();
    if(e.idx!=null&&e.idx<3&&e.pl){const ch=chains.get(e.pl)||[]; for(const alt of ch.slice(1).filter(a=>/hindi/i.test(a.language||'')&&(!a.height||!ch[0].height||a.height<=ch[0].height)).slice(0,2)){playlistText(alt.url,alt.ref).then(pl=>{const aid=segIndex.get(alt.url+'|'+Math.min(e.idx,pl.segments-1)); if(aid)prefetchSeg(aid);}).catch(()=>{});}}
    try{
      const got=await Promise.race([fetchSegShared(sid),new Promise((_,rej)=>setTimeout(()=>rej(new Error('segment cap')),(e.idx!=null&&e.idx<3)?1800:6500))]);
      const rm2=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
      if(rm2){const start=+rm2[1]; const end=rm2[2]?Math.min(+rm2[2],got.b.length-1):got.b.length-1;
        if(start>got.b.length-1){res.writeHead(416,{'Content-Range':'bytes */'+got.b.length,...CORS});return res.end();}
        const part=got.b.subarray(start,end+1);
        res.writeHead(206,{'Content-Type':got.ct,'Content-Length':part.length,'Content-Range':`bytes ${start}-${end}/${got.b.length}`,'Accept-Ranges':'bytes',...CORS,'x-spy-relay':'render'});return res.end(part);}
      return sendBuf(res,200,got.b,got.ct,{'x-spy-relay':'render','Accept-Ranges':'bytes'});
    }catch(err){
      // Primary segment failed/stalled: same index from next Hindi playlist.
      const chain=(e.pl&&chains.get(e.pl))||[];
      const fbDeadline=segT0+((e.idx!=null&&e.idx<3)?8000:9000); // total cap; big Hindi seg0 (1.1MB) upstream can take 8s, Hindi 480 alt must get time
      for(const alt of chain.slice(1).filter(a=>(!a.height||!chain[0].height||a.height<=chain[0].height)&&(!/hindi/i.test(chain[0].language||'')||/hindi/i.test(a.language||'')))){
        if(Date.now()>fbDeadline)break;
        try{
          const pl=await Promise.race([playlistText(alt.url,alt.ref),new Promise((_,rej)=>setTimeout(()=>rej(new Error('fb cap')),Math.max(1,fbDeadline-Date.now())))]);
          const ai=Math.min(e.idx||0,pl.segments-1); if(ai<0)continue;
          const aid=segIndex.get(alt.url+'|'+ai); const ae=aid&&segMap.get(aid); if(!ae)continue;
          const got=segCache.get(aid)||diskSeg(aid)||await Promise.race([fetchSegShared(aid),new Promise((_,rej)=>setTimeout(()=>rej(new Error('fb seg cap')),Math.max(1,fbDeadline-Date.now())))]);
          console.log(new Date().toISOString(),'segment fallback',String(err.message||err),'->',alt.provider,alt.height,'idx',e.idx);
          storeSeg(sid,got,e.idx);
          return sendBuf(res,200,got.b,got.ct,{'x-spy-relay':'render-fallback'});
        }catch(_){}
      }
      res.writeHead(502,{'Content-Type':'application/json',...CORS});return res.end('{"error":"segment unavailable"}');
    }
  }
  if(!target||!/^https?:\/\//.test(target)){res.writeHead(400,{'Content-Type':'application/json',...CORS});return res.end('{"error":"bad url"}');}
  const isM3u8=/\.m3u8(\?|$)|master\.txt/i.test(target);
  if(isM3u8&&req.method!=='HEAD'){
    const chain=chains.get(target)||[{url:target,ref}];
    let lastErr=null;
    // Race Hindi alternates: serial fallback at 3.5s each is not fallback,
    // it is a stall. First working playlist wins, all are Hindi-first rows.
    const cap=(p,ms)=>Promise.race([p,new Promise((_,rej)=>setTimeout(()=>rej(new Error('playlist cap')),ms))]);
    const maxH=chain[0].height||720;
    const primHindi=/hindi/i.test(chain[0].language||'');
    let alts=chain.map((c,i)=>({c,i})).filter(({c})=>!c.height||c.height<=maxH).slice(1);
    if(primHindi){const hAlts=alts.filter(({c})=>/hindi/i.test(c.language||'')); if(hAlts.length)alts=hAlts;} // race must not let English playlist win over Hindi alternate
    // Hedge: alternates start after 1.2s instead of waiting out the primary
    // cap serially; first working Hindi playlist wins.
    const attempts=[cap(playlistText(chain[0].url,chain[0].ref||ref),3000).then(pl=>({pl,i:0})),
      ...alts.map(({c,i})=>new Promise((resolve,reject)=>setTimeout(()=>
        cap(playlistText(c.url,c.ref||ref),4000).then(pl=>resolve({pl,i}),reject),400)))];
    let raced=await Promise.any(attempts).catch(e=>{lastErr=e;return null;});
    if(raced){
      const {pl,i}=raced;
      if(i>0)console.log(new Date().toISOString(),'playlist fallback ->',chain[i].provider,chain[i].height);
      const out={'Content-Type':'application/vnd.apple.mpegurl',...CORS,'x-spy-relay':i?'vm-fallback':'vm'};
      if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(pl.text); out['Content-Encoding']='gzip'; out['Content-Length']=gz.length; res.writeHead(200,out); return res.end(gz);}
      res.writeHead(200,out); return res.end(pl.text);
    }
    res.writeHead(502,{'Content-Type':'application/json',...CORS});return res.end(JSON.stringify({error:String(lastErr&&lastErr.message||'playlist unavailable')}));
  }
  // Direct file / MPD: try chain before sending headers so 403/429/5xx and
  // stalls move to the next Hindi source without a player retry.
  const chain=chains.get(target)||[{url:target,ref}];
  if(chain[0].cls==='mpd'&&req.method!=='HEAD'){
    const mc=manifestCache.get(target);
    if(mc&&Date.now()-mc.at<600000){res.writeHead(200,{'Content-Type':'application/dash+xml',...CORS,'x-spy-relay':'render-cache'});return res.end(mc.text);}
  }
  const exactRange=!!req.headers.range||req.method==='HEAD'; const dChain=exactRange?[chain[0]]:((/hindi/i.test(chain[0].language||'')&&chain.slice(1).some(c=>/hindi/i.test(c.language||'')))?chain.filter(c=>/hindi/i.test(c.language||'')):chain); // Range = MKV header/seek offsets in THIS file; alternate-source bytes corrupt MSE and stall Reading headers
  let up=null,used=0,lastStatus=502;
  // Hedge direct sources: alternate starts after 1.5s, first good headers
  // win. Serial 8s timeouts made direct-only titles buffer >15s.
  // First-headers winner can be a trickling host (headers fast, body slow).
  // Race to first 128KB of body instead; winner prefix is replayed below.
  let prefix=null;
  const tries=dChain.map((c,i)=>new Promise((resolve,reject)=>setTimeout(async()=>{
    try{const r=await fetchUp(c.url,c.ref||ref,4500,req.headers.range,req.method==='HEAD'?'HEAD':'GET');
      if(BAD.has(r.status)){lastStatus=r.status; try{await r.body?.cancel();}catch(_){} reject(new Error('bad '+r.status)); return;}
      if(req.method==='HEAD'||!r.body||/dash\+xml/i.test(r.headers.get('content-type')||'')){resolve({r,i,pre:null}); return;}
      const reader=r.body.getReader(); const chunks=[]; let got=0, bodyDone=false;
      const deadline=Date.now()+3500;
      while(got<(exactRange?16384:131072)&&Date.now()<deadline){
        const step=await Promise.race([reader.read(),new Promise(res=>setTimeout(()=>res({timeout:true}),Math.max(1,deadline-Date.now())))]);
        if(step.timeout||step.done){bodyDone=!!step.done;break;}
        chunks.push(Buffer.from(step.value)); got+=step.value.length;
      }
      if(got<16384&&!bodyDone){try{await reader.cancel();}catch(_){} reject(new Error('direct trickle '+got)); return;}
      resolve({r,i,pre:Buffer.concat(chunks),reader});
    }catch(e){reject(e);}
  },i*500)));
  const won=await Promise.any(tries).catch(()=>null);
  if(won){up=won.r;used=won.i;prefix=won.pre||null;
    tries.forEach((t,i)=>{if(i!==used)t.then(w=>{try{if(w.reader)w.reader.cancel();else w.r.body?.cancel();}catch(_){}}).catch(()=>{});});}
  if(!up){res.writeHead(lastStatus,{'Content-Type':'application/json',...CORS});return res.end('{"error":"source unavailable"}');}
  if(used>0)console.log(new Date().toISOString(),'direct fallback ->',dChain[used].provider,dChain[used].height);
  const ct=up.headers.get('content-type')||'';
  const out={...CORS,'x-spy-relay':used?'vm-fallback':'vm'};
  for(const k of ['content-type','content-length','content-range','accept-ranges'])if(up.headers.get(k))out[k]=up.headers.get(k);
  const effTarget=dChain[used].url, effRef=dChain[used].ref||ref;
  const isMpd=/dash\+xml/i.test(ct)||/\.mpd(\?|$)/i.test(effTarget);
  if(isMpd&&up.ok&&req.method!=='HEAD'){
    let text=await up.text(); const base=new URL(effTarget);
    const px=(u)=>`/api/play-proxy?url=${encodeURIComponent(new URL(u,base).href)}&ref=${encodeURIComponent(effRef)}`;
    text=text.replace(/<BaseURL>([^<]+)<\/BaseURL>/g,(m,u)=>`<BaseURL>${px(u.trim())}</BaseURL>`)
             .replace(/(media|initialization|sourceURL)="([^"]+)"/g,(m,k,u)=>u.includes('$')?m:`${k}="${px(u)}"`);
    if(!/<BaseURL>/.test(text)) text=text.replace(/(<MPD[^>]*>)/,`$1<BaseURL>${px('./')}</BaseURL>`);
    delete out['content-length'];delete out['content-range'];
    manifestCache.set(target,{at:Date.now(),text}); if(manifestCache.size>100)manifestCache.delete(manifestCache.keys().next().value);
    res.writeHead(up.status,out);return res.end(text);
  }
  res.writeHead(up.status,out);
  if(req.method==='HEAD'||!up.body)return res.end();
  if(prefix&&prefix.length&&!res.write(prefix))await new Promise(r=>{res.once('drain',r);res.once('close',r);});
  const reader=(won&&won.reader)||up.body.getReader();
  let closed=false; res.on('close',()=>{closed=true; reader.cancel().catch(()=>{});});
  try{
    while(true){const{done,value}=await reader.read();if(done||closed)break;
      if(!res.write(Buffer.from(value))) await new Promise(r=>{res.once('drain',r); res.once('close',r);});}
  }catch(e){ if(!closed) console.log(new Date().toISOString(),'stream body error',String(e&&e.message||e)); }
  if(!res.writableEnded)res.end();
}
async function refreshEntry(cacheKey,url,reqHeaders){
  if(refreshing.has(cacheKey)||refreshing.size>=3)return; refreshing.add(cacheKey);
  try{
    const fullUrl=new URL(url.toString()); fullUrl.searchParams.set('full','1'); // background refresh waits for every provider; fast partial never sticks
    const request=new Request(fullUrl.toString(),{method:'GET',headers:reqHeaders});
    const out=await worker.fetch(request,{},{waitUntil(p){Promise.resolve(p).catch(()=>{});}});
    const headers={}; out.headers.forEach((v,k)=>{headers[k]=v;});
    headers['x-spy-relay']='render'; headers['x-spy-cache']='MISS';
    let body=Buffer.from(await out.arrayBuffer());
    if(out.status===200)body=storeEntry(cacheKey,url,headers,body)||body;
  }catch(_){}finally{refreshing.delete(cacheKey);}
}
const warmAt=new Map();
function warmPrimary(sources){}
function storeEntry(cacheKey,url,headers,body){
  try{let j=JSON.parse(body.toString()); const prev=respCache.get(cacheKey);
    // Union merge: a partial/provider-flap refresh must never drop providers
    // an earlier extraction found (MovieBox/Torrent/Dramachi vanished from UI
    // while API full list had them). New rows first, missing prev rows kept.
    if(prev&&Array.isArray(j.sources)){
      try{const pj=JSON.parse(prev.body.toString());
        if(Array.isArray(pj.sources)&&pj.sources.length){
          const key=x=>{const u=x.downloadUrl||x.url||''; let inner=u; if(u.startsWith('/api/')){try{inner=new URL('https://spytube.in'+u).searchParams.get('url')||u;}catch(_){}} return (x.scraperName||'')+'|'+inner.split('?')[0];};
          const seen=new Set(j.sources.map(key));
          // Only keep prev rows for providers missing from the new
          // extraction; keeping every missing row forever pinned
          // stale rows (wrong-sequel torrents) after extractor fixes.
          const newProviders=new Set(j.sources.map(x=>x.scraperName||''));
          const kept=pj.sources.filter(x=>!seen.has(key(x))&&!newProviders.has(x.scraperName||''));
          if(kept.length){j={...j,sources:[...j.sources,...kept],count:j.sources.length+kept.length,partial:!!(j.partial&&pj.partial)}; body=Buffer.from(JSON.stringify(j)); console.log(new Date().toISOString(),'cache merge kept',kept.length,'prev rows providers',JSON.stringify([...new Set(kept.map(x=>x.scraperName))]));}
          else if(!pj.partial&&j.partial){j={...j,partial:false}; body=Buffer.from(JSON.stringify(j));}
        }}catch(_){}
    }
    const n=(j.sources||j.downloads||[]).length;
    if(n>0){
      respCache.set(cacheKey,{at:Date.now(),ttl:j.partial?45000:(n>=10?600000:60000),headers:{...headers},body});
      if(respCache.size>200)respCache.delete(respCache.keys().next().value); persistRespCache();
      registerChains(j.sources);
      if(url.pathname==='/api/streams'&&Array.isArray(j.sources))try{warmPrimary(JSON.parse(transformPayload(body).toString()).sources);}catch(_){}
    }
  }catch(_){}
  return body;
}
export async function extractionHandler(req, res) {
  const t0=Date.now(); let bytes=0; const origEnd=res.end.bind(res); const origWrite=res.write.bind(res); res.write=(c,...a)=>{if(c)bytes+=Buffer.byteLength(c); return origWrite(c,...a);}; res.end=(c,...a)=>{if(c&&typeof c!=='function')bytes+=Buffer.byteLength(c); const _u=new URL(req.url,'https://spytube.in'); console.log(new Date().toISOString(),req.method,_u.pathname+(_u.searchParams.get('s')?'?s='+_u.searchParams.get('s'):''),(_u.searchParams.get('tmdbId')?'tmdb='+_u.searchParams.get('tmdbId'):''),res.statusCode,bytes+'B',(Date.now()-t0)+'ms',req.headers['range']||'',req.headers['user-agent']?.slice(0,40)||''); return origEnd(c,...a);};
  try {
    const url = new URL(req.url, 'https://spytube.in');
    if (url.pathname === '/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end('{"ok":true,"relay":"spytube-external","v":6,"extraction":true}'); }
    if (url.pathname === '/api/resolve') {
      // Metadata only: landing -> fresh direct URL for the edge worker.
      // Playback bytes never pass through the relay (no-VM rule).
      const fid = url.searchParams.get('id') || '';
      if (fid) { const e = segMap.get(fid);
        if (!e) { res.writeHead(404, {'Content-Type':'application/json',...CORS}); return res.end('{"error":"unknown id"}'); }
        res.writeHead(200, {'Content-Type':'application/json',...CORS}); return res.end(JSON.stringify({directUrl:e.target})); }
      const landing = url.searchParams.get('url') || '';
      const hit = resolveCache.get(landing);
      // force=1: edge mirror failed (403/quota/HTML); cached mirror is
      // the dead one, resolve a fresh mirror instead of pinning it.
      if (!url.searchParams.get('force') && hit && hit.exp > Date.now()) { res.writeHead(200, {'Content-Type':'application/json',...CORS}); return res.end(JSON.stringify({directUrl:hit.url})); }
      const direct = await resolveLandingUrl(landing, url.searchParams.get('ref') || '').catch(() => null);
      if (!direct) { res.writeHead(502, {'Content-Type':'application/json',...CORS}); return res.end('{"error":"landing resolve failed"}'); }
      const q = new URL(direct).searchParams; const dm = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(q.get('X-Amz-Date') || '');
      const se = dm && q.get('X-Amz-Expires') ? Date.UTC(+dm[1],+dm[2]-1,+dm[3],+dm[4],+dm[5],+dm[6]) + (+q.get('X-Amz-Expires'))*1000 : 0;
      resolveCache.set(landing, { url: direct, exp: Math.max(Math.min(se ? se - 120000 : Infinity, Date.now() + 1800000), Date.now() + 60000) });
      if (resolveCache.size > 500) resolveCache.delete(resolveCache.keys().next().value);
      res.writeHead(200, {'Content-Type':'application/json',...CORS}); return res.end(JSON.stringify({directUrl:direct}));
    }
    if (['/api/play-proxy','/api/stream-proxy'].includes(url.pathname)) return await streamProxy(req,res,url);
    if (!['/api/streams','/api/downloads'].includes(url.pathname)) { res.writeHead(404, {'Content-Type':'application/json'}); return res.end('{"error":"not found"}'); }
    const cacheKey=url.pathname+'?'+[...url.searchParams.entries()].filter(([k])=>k!=='title'&&k!=='year'&&k!=='full').sort().map(([k,v])=>k+'='+v).join('&'); // title/year fragment cache: fuller list under one key, partial under another
    if(url.pathname==='/api/downloads'){
      const sKey='/api/streams?'+cacheKey.split('?')[1]; const sHit=respCache.get(sKey);
      if(sHit&&Date.now()-sHit.at<1800000){
        try{const sj=JSON.parse(sHit.body.toString());
          if(Array.isArray(sj.sources)&&sj.sources.length){
            const sizeMB=(sz)=>{const m=String(sz||'').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);return m?parseFloat(m[1])*(m[2].toUpperCase()==='GB'?1024:1):0;};
            const downloads=sj.sources.filter(x=>!x.isHls).sort((a,b)=>{const ah=/hindi/i.test(a.language||'');const bh=/hindi/i.test(b.language||'');if(ah!==bh)return ah?-1:1;return (b.height||0)-(a.height||0)||sizeMB(b.size)-sizeMB(a.size);})
              .map((x,i)=>({id:'dl-'+i,url:x.url,streamUrl:x.url,downloadUrl:x.downloadUrl||x.url,quality:x.quality,height:x.height,size:x.size,format:x.format,description:[x.format,x.language].filter(Boolean).join(' \u2022 '),language:x.language,source:x.scraperName,rawLabel:x.rawLabel}));
            const body=Buffer.from(JSON.stringify({success:downloads.length>0,server:'SPYTube',downloads}));
            if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(body);res.writeHead(200,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Content-Encoding':'gzip','Content-Length':gz.length,'x-spy-cache':'DERIVED'});return res.end(gz);}
            res.writeHead(200,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','x-spy-cache':'DERIVED'});return res.end(body);
          }}catch(_){}
      }
    }
    const hit=respCache.get(cacheKey);
    if(hit&&Date.now()-hit.at<1800000&&url.searchParams.get('full')!=='1'){
      // Stale-while-revalidate: serve instantly, refresh full source list in
      // background so an early partial answer never sticks for 10 minutes.
      // Full refresh is expensive (waits every provider): only for partial
      // lists or lists older than 10 min, not every hit after 60s.
      let hitPartial=false; try{hitPartial=!!JSON.parse(hit.body.toString()).partial;}catch(_){}
      if((hitPartial&&Date.now()-hit.at>5000)||Date.now()-hit.at>60000)refreshEntry(cacheKey,url,req.headers); // provider flap can return all-done zero for MovieBox/Dramachi; merge refresh keeps improving list
      if(url.pathname==='/api/streams')try{warmPrimary(JSON.parse(transformPayload(hit.body).toString()).sources);}catch(_){}
      const hh={...hit.headers,'x-spy-cache':'HIT'}; delete hh['content-length'];
      const hbody=url.pathname==='/api/streams'?transformPayload(hit.body):hit.body;
      if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(hbody); hh['Content-Encoding']='gzip'; hh['Content-Length']=gz.length; res.writeHead(200,hh); return res.end(gz);}
      res.writeHead(200,hh); return res.end(hbody);}
    const request = new Request(url.toString(), { method: req.method, headers: req.headers });
    const out = await worker.fetch(request, {}, { waitUntil(p){ Promise.resolve(p).catch(()=>{}); } });
    const headers = {}; out.headers.forEach((v,k)=>{ headers[k]=v; });
    headers['x-spy-relay']='render'; headers['x-spy-cache']='MISS';
    let body=Buffer.from(await out.arrayBuffer());
    if(out.status===200){body=storeEntry(cacheKey,url,headers,body)||body; try{if(JSON.parse(body.toString()).partial)setTimeout(()=>refreshEntry(cacheKey,url,req.headers),1000);}catch(_){}}
    const tbody=url.pathname==='/api/streams'?transformPayload(body):body;
    delete headers['content-length'];
    if(/gzip/.test(req.headers['accept-encoding']||'')&&tbody.length>1024){const gz=zlib.gzipSync(tbody); headers['Content-Encoding']='gzip'; headers['Content-Length']=gz.length; res.writeHead(out.status, headers); return res.end(gz);}
    res.writeHead(out.status, headers);
    res.end(tbody);
  } catch (e) {
    console.log(new Date().toISOString(),'request error',req.method,req.url?.slice(0,120),String(e&&e.message||e),'headersSent='+res.headersSent);
    if(res.writableEnded) return;
    if(res.headersSent){ res.destroy(); return; }
    try{ res.writeHead(500, {'Content-Type':'application/json'});
      res.end(JSON.stringify({error:String(e && e.message || e)})); }catch(_){ try{res.destroy();}catch(__){} }
  }
}
process.on('uncaughtException',e=>console.log(new Date().toISOString(),'uncaughtException',String(e&&e.stack||e)));
process.on('unhandledRejection',e=>console.log(new Date().toISOString(),'unhandledRejection',String(e&&e.stack||e)));
