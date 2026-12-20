const VERSION=3,SIZE=17+4*VERSION,DATA_WORDS=55,ECC_WORDS=15;
function gfMultiply(x,y){let z=0;while(y){if(y&1)z^=x;y>>=1;x<<=1;if(x&0x100)x^=0x11d}return z}
function rsGenerator(degree){let poly=[1];for(let i=0;i<degree;i++){const next=Array(poly.length+1).fill(0);for(let j=0;j<poly.length;j++){next[j]^=poly[j];next[j+1]^=gfMultiply(poly[j],gfPower(i))}poly=next}return poly}
function gfPower(n){let x=1;for(let i=0;i<n;i++)x=gfMultiply(x,2);return x}
function errorCorrection(data){const gen=rsGenerator(ECC_WORDS),rem=Array(ECC_WORDS).fill(0);for(const byte of data){const factor=byte^rem[0];rem.copyWithin(0,1);rem[ECC_WORDS-1]=0;for(let j=0;j<ECC_WORDS;j++)rem[j]^=gfMultiply(gen[j+1],factor)}return rem}
function encodeBytes(text){const bytes=[...new TextEncoder().encode(text)];if(bytes.length>53)throw Error('El código es demasiado largo para el QR.');const bits=[];const append=(n,count)=>{for(let i=count-1;i>=0;i--)bits.push((n>>>i)&1)};append(0b0100,4);append(bytes.length,8);for(const b of bytes)append(b,8);for(let i=0;i<Math.min(4,DATA_WORDS*8-bits.length);i++)bits.push(0);while(bits.length%8)bits.push(0);const data=[];for(let i=0;i<bits.length;i+=8)data.push(bits.slice(i,i+8).reduce((v,b)=>(v<<1)|b,0));for(let pad=0;data.length<DATA_WORDS;pad++)data.push(pad%2?0x11:0xec);return [...data,...errorCorrection(data)]}
function qrMatrix(text){const codewords=encodeBytes(text),m=Array.from({length:SIZE},()=>Array(SIZE).fill(false)),reserved=Array.from({length:SIZE},()=>Array(SIZE).fill(false));const set=(x,y,v)=>{if(x>=0&&x<SIZE&&y>=0&&y<SIZE){m[y][x]=Boolean(v);reserved[y][x]=true}};
 const finder=(cx,cy)=>{for(let dy=-1;dy<=7;dy++)for(let dx=-1;dx<=7;dx++){const dist=Math.max(Math.abs(dx-3),Math.abs(dy-3));set(cx+dx,cy+dy,dist!==2&&dist!==4)}};
 finder(0,0);finder(SIZE-7,0);finder(0,SIZE-7);
 for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)set(22+dx,22+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1);
 for(let i=8;i<SIZE-8;i++){set(i,6,i%2===0);set(6,i,i%2===0)}
 const formatData=(0b01<<3)|0;let rem=formatData<<10;for(let i=14;i>=10;i--)if((rem>>>i)&1)rem^=0x537<<(i-10);const format=((formatData<<10)|rem)^0x5412;const bit=i=>((format>>>i)&1)!==0;
 for(let i=0;i<=5;i++)set(8,i,bit(i));set(8,7,bit(6));set(8,8,bit(7));set(7,8,bit(8));for(let i=9;i<15;i++)set(14-i,8,bit(i));for(let i=0;i<8;i++)set(SIZE-1-i,8,bit(i));for(let i=8;i<15;i++)set(8,SIZE-15+i,bit(i));set(8,SIZE-8,true);
 const allBits=[];for(const c of codewords)for(let i=7;i>=0;i--)allBits.push((c>>>i)&1);let bitIndex=0;
 for(let right=SIZE-1;right>=1;right-=2){if(right===6)right--;const upward=((right+1)&2)===0;for(let vert=0;vert<SIZE;vert++){const y=upward?SIZE-1-vert:vert;for(let j=0;j<2;j++){const x=right-j;if(!reserved[y][x]){const value=bitIndex<allBits.length?allBits[bitIndex++]:0;m[y][x]=Boolean(value^(((x+y)%2)===0?1:0))}}}}
 return m}
export function qrSvg(text){const m=qrMatrix(text),quiet=4,total=SIZE+quiet*2;let path='';for(let y=0;y<SIZE;y++)for(let x=0;x<SIZE;x++)if(m[y][x])path+=`M${x+quiet} ${y+quiet}h1v1h-1z`;return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="Código QR de la entrada" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#09090d"/></svg>`}
export function renderQr(text,target){target.innerHTML=qrSvg(text)}
