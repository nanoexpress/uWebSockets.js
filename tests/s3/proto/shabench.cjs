const crypto=require('crypto');
const canon='GET\n/bkt/some/key/of/normal/length-000123.json\n\nhost:bucket.s3.us-east-1.amazonaws.com\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:20261216T091124Z\n\nhost;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD';
const key=crypto.randomBytes(32);
const K=new Uint32Array(64);{let n=0;for(let i=2;n<64;i++){let p=true;for(let j=2;j*j<=i;j++)if(i%j===0){p=false;break}if(p)K[n++]=(Math.cbrt(i)%1*2**32)>>>0}}
const Ki=new Int32Array(K.buffer);
const H0=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19].map(x=>x|0);
const W=new Int32Array(64), st=new Int32Array(8);
function block(st){ // W[0..15] set
  const w=W,k=Ki;
  let a=st[0],b=st[1],c=st[2],d=st[3],e=st[4],f=st[5],g=st[6],h=st[7];
  for(let i=0;i<64;i++){
    let x;
    if(i<16)x=w[i];else{const p=w[i-15],q=w[i-2];x=w[i]=((p>>>7|p<<25)^(p>>>18|p<<14)^p>>>3)+w[i-7]+((q>>>17|q<<15)^(q>>>19|q<<13)^q>>>10)+w[i-16]|0}
    const t1=h+((e>>>6|e<<26)^(e>>>11|e<<21)^(e>>>25|e<<7))+(g^e&(f^g))+k[i]+x|0;
    const t2=((a>>>2|a<<30)^(a>>>13|a<<19)^(a>>>22|a<<10))+(a&b|c&(a|b))|0;
    h=g;g=f;f=e;e=d+t1|0;d=c;c=b;b=a;a=t1+t2|0;
  }
  st[0]=st[0]+a|0;st[1]=st[1]+b|0;st[2]=st[2]+c|0;st[3]=st[3]+d|0;st[4]=st[4]+e|0;st[5]=st[5]+f|0;st[6]=st[6]+g|0;st[7]=st[7]+h|0;
}
function update(st,s,total){ // ascii string, total length incl. prefix bytes
  const n=s.length; let i=0;
  for(;i+64<=n;i+=64){for(let j=0,p=i;j<16;j++,p+=4)W[j]=s.charCodeAt(p)<<24|s.charCodeAt(p+1)<<16|s.charCodeAt(p+2)<<8|s.charCodeAt(p+3);block(st)}
  W.fill(0,0,16);
  let r=n-i;for(let p=0;p<r;p++)W[p>>2]|=s.charCodeAt(i+p)<<(24-(p&3)*8);
  W[r>>2]|=0x80<<(24-(r&3)*8);
  if(r>55){block(st);W.fill(0,0,16)}
  W[15]=total*8;block(st);
}
const HEX=Array.from({length:256},(_,i)=>i.toString(16).padStart(2,'0'));
const hex=st=>{let s='';for(let i=0;i<8;i++){const v=st[i];s+=HEX[v>>>24]+HEX[v>>>16&255]+HEX[v>>>8&255]+HEX[v&255]}return s};
function jsSha(s){st.set(H0);update(st,s,s.length);return hex(st)}
const kb=new Uint8Array(64);kb.set(key);const pad=(x)=>{for(let i=0;i<16;i++)W[i]=(kb[4*i]^x)<<24|(kb[4*i+1]^x)<<16|(kb[4*i+2]^x)<<8|(kb[4*i+3]^x);const t=new Int32Array(H0);block(t);return t};
const ip=pad(0x36),op=pad(0x5c);
function jsHmac(s){st.set(ip);update(st,s,64+s.length);for(let i=0;i<8;i++)W[i]=st[i];W[8]=0x80000000|0;for(let i=9;i<15;i++)W[i]=0;W[15]=96*8;st.set(op);block(st);return hex(st)}
const ib=Buffer.alloc(4096+64,0x36),ob=Buffer.alloc(96,0x5c);for(let i=0;i<64;i++){ib[i]=kb[i]^0x36;ob[i]=kb[i]^0x5c}
const oneHmac=s=>{const n=ib.latin1Write(s,64);const d=crypto.hash('sha256',ib.subarray(0,64+n),'latin1');ob.latin1Write(d,64);return crypto.hash('sha256',ob,'hex')};
const sts=h=>`AWS4-HMAC-SHA256\n20261216T091124Z\n20261216/us-east-1/s3/aws4_request\n${h}`;
const impl={
 js:c=>jsHmac(sts(jsSha(c))),
 node:c=>crypto.createHmac('sha256',key).update(sts(crypto.hash('sha256',c,'hex'))).digest('hex'),
 one:c=>oneHmac(sts(crypto.hash('sha256',c,'hex'))),
};
console.log(new Set(Object.values(impl).map(f=>f(canon))).size===1);
for(let r=0;r<3;r++)for(const k in impl){let x=0;const t=process.hrtime.bigint();for(let i=0;i<100000;i++)x+=impl[k](canon).length;console.log(process.version,k,(Number(process.hrtime.bigint()-t)/1e8).toFixed(2),'µs')}
