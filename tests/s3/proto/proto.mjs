// which transport: the same signed GET of 1 kB, sequential and 64 at once
import http from 'node:http'; import net from 'node:net'; import crypto from 'node:crypto';
setTimeout(()=>process.exit(2),60000).unref();
const port=+process.env.S3_PORT, kind=process.argv[2];
const K='AKIDTEST',S='SECRETtestKEY/+x',R='us-east-1',host='127.0.0.1:'+port;
const h=(k,d)=>crypto.createHmac('sha256',k).update(d).digest();
let key,day;
function sign(method,path){ const date=new Date().toISOString().replace(/[-:]|\.\d+/g,''); const d=date.slice(0,8);
 if(d!==day){day=d;key=h(h(h(h('AWS4'+S,d),R),'s3'),'aws4_request');}
 const canon=`${method}\n${path}\n\nhost:${host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${date}\n\nhost;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD`;
 const sts=`AWS4-HMAC-SHA256\n${date}\n${d}/${R}/s3/aws4_request\n${crypto.hash('sha256',canon,'hex')}`;
 return [date,`AWS4-HMAC-SHA256 Credential=${K}/${d}/${R}/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${crypto.createHmac('sha256',key).update(sts).digest('hex')}`]; }
const agent=new http.Agent({keepAlive:true,maxSockets:256});
const ops={
 fetch: async(m,p,b)=>{const[d,a]=sign(m,p);const r=await fetch(`http://${host}${p}`,{method:m,body:b,headers:{'x-amz-content-sha256':'UNSIGNED-PAYLOAD','x-amz-date':d,authorization:a}});return r.arrayBuffer()},
 http: (m,p,b)=>new Promise((res,rej)=>{const[d,a]=sign(m,p);const q=http.request({agent,host:'127.0.0.1',port,method:m,path:p,headers:{host,'x-amz-content-sha256':'UNSIGNED-PAYLOAD','x-amz-date':d,authorization:a,...(b?{'content-length':b.length}:{})}},r=>{const c=[];r.on('data',x=>c.push(x));r.on('end',()=>res(Buffer.concat(c)))});q.on('error',rej);q.end(b)}),
 net: (()=>{const idle=[];return(m,p,b)=>new Promise((res,rej)=>{const[d,a]=sign(m,p);let s=idle.pop();
  if(!s){s=net.connect({port,host:'127.0.0.1',noDelay:true,keepAlive:true});s.on('data',c=>{ if(s.need===-1){const i=c.indexOf('\r\n\r\n');const hd=c.latin1Slice(0,i);const m=/content-length: (\d+)/i.exec(hd);s.need=m?+m[1]:0;s.parts=[];c=c.subarray(i+4)} s.parts.push(c);s.need-=c.length;if(s.need<=0){const r=s.res;idle.push(s);r(s.parts.length===1?s.parts[0]:Buffer.concat(s.parts))}});s.on('error',e=>s.rej(e))}
  s.need=-1;s.res=res;s.rej=rej;
  s.write(`${m} ${p} HTTP/1.1\r\nhost: ${host}\r\nx-amz-content-sha256: UNSIGNED-PAYLOAD\r\nx-amz-date: ${d}\r\nauthorization: ${a}\r\n${b?'content-length: '+b.length+'\r\n':''}\r\n${b??''}`,'latin1')})})()
};
let op;
if(kind==='bun'){const c=new Bun.S3Client({accessKeyId:K,secretAccessKey:S,bucket:'bkt',region:R,endpoint:'http://'+host});op=(m,p,b)=>m==='PUT'?c.write('k',b):c.file('k').arrayBuffer()} else op=ops[kind];
await op('PUT','/bkt/k','x'.repeat(1024));
for(const conc of [1,64]){
 const run=async(n)=>{let left=n;await Promise.all(Array.from({length:conc},async()=>{while(left-->0)await op('GET','/bkt/k')}))};
 await run(3000);
 const N=conc===1?4000:12000; const c0=process.cpuUsage(),t0=process.hrtime.bigint(); await run(N);
 const c=process.cpuUsage(c0),t=Number(process.hrtime.bigint()-t0)/1e3;
 console.log(kind.padEnd(6),'conc',conc,'wall µs/op',(t/N).toFixed(1),'cpu µs/op',((c.user+c.system)/N).toFixed(1));
}
process.exit(0);
