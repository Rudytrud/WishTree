const source='https://wishtree-beta.vercel.app/api/impact'
async function impact(){
 try{
  const response=await fetch(source,{redirect:'manual',headers:{Accept:'application/json'}})
  if(!response.ok)throw Error()
  const {charityCollected}=await response.json()
  if(!Number.isFinite(charityCollected?.sol)||charityCollected.sol<0)throw Error()
  return Response.json({charityCollected:{sol:charityCollected.sol}},{headers:{'cache-control':'private, max-age=15'}})
 }catch{return Response.json({error:'Fee data unavailable'},{status:503})}
}
const json=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}})
const toys='1756826b-8b9b-5f09-a95c-98ff34592a89'
const wish='9b4dae4e-d8c1-4322-a594-35a4858296b2'
const solMint='So11111111111111111111111111111111111111112'
const base58='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function validMint(value){
 if(typeof value!=='string'||value.length<32||value.length>44)return false
 let n=0n
 for(const char of value){
  const digit=base58.indexOf(char)
  if(digit<0)return false
  n=n*58n+BigInt(digit)
 }
 return n>0n && value.match(/^1*/)[0].length+Math.ceil(n.toString(16).length/2)===32
}
async function owner(req,env){
 const email=req.headers.get('oai-authenticated-user-email')
 if(!email||!req.headers.get('oai-authenticated-user-id'))return false
 const bytes=new TextEncoder().encode(email.trim().toLowerCase())
 const digest=await crypto.subtle.digest('SHA-256',bytes)
 const expected = env.OWNER_EMAIL_SHA256
 if(!expected)return false
 return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('')===expected
}
async function saveMint(req,db,env){
 if(req.method!=='POST'||req.headers.get('origin')!==new URL(req.url).origin||!req.headers.get('content-type')?.startsWith('application/json')||!await owner(req,env))return json({error:'Forbidden'},403)
 const mint=(await req.json().catch(()=>null))?.mint
 if(!validMint(mint))return json({error:'Invalid mint'},400)
 await db.prepare("INSERT INTO tracker(id,mint) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET mint=excluded.mint, revision=revision+1, refresh_at=0, snapshot='{}' WHERE mint<>excluded.mint").bind(mint).run()
 return json({mint})
}

async function readSource(mint,path){
 const res=await fetch('https://api.donate.gg/api/v2/coins/101/'+mint+'/'+path,{redirect:'manual',headers:{Accept:'application/json'},signal:AbortSignal.timeout(5500)})
 if(res.status===404&&path==='stats')return null
 if(!res.ok)throw Error('Source HTTP '+res.status)
 return res.json()
}
function accumulate(page,mint,scan){
 if(!Array.isArray(page.items)||!(page.nextCursor===null||typeof page.nextCursor==='string'))throw Error('Invalid donation page')
 for(const gift of page.items){
  if(gift.status!=='settled'||gift.coin?.address!==mint||gift.coin.chainId!==101||!gift.id||!gift.transactionHash)throw Error('Unexpected donation')
  if(scan.last===gift.id)continue
  scan.first??=gift.id
  scan.last=gift.id
  scan.count++
  if(gift.token?.address!==solMint||gift.token.chainId!==101||gift.token.decimals!==9)continue
  for(const share of gift.beneficiaries){
   if(share.type!=='charity'||![toys,wish].includes(share.id))continue
   if(!/^[0-9]+$/.test(share.amountAtomic))throw Error('Invalid amount')
   const key=share.id===toys?'marineToysForTots':'makeAWishAmerica'
   scan[key]=String(BigInt(scan[key])+BigInt(share.amountAtomic))
   scan.matched=true
  }
 }
 scan.cursor=page.nextCursor
}
async function update(mint,state){
 if(!state.scan){
  const info=await readSource(mint,'stats')
  if(!info){
   if(state.complete)throw Error('Missing coin')
   return {status:'waiting'}
  }
  const target=info.stats?.settledCount
  if(!Number.isSafeInteger(target)||target<0)throw Error('Invalid stats')
  if(state.complete?.count===target&&Date.now()-state.complete.rebuilt<3600000)return {...state,status:state.complete.status}
  state.scan={target,count:0,marineToysForTots:'0',makeAWishAmerica:'0'}
 }
 const scan=state.scan
 if(scan.target>0){
  const suffix=scan.cursor?'&cursor='+encodeURIComponent(scan.cursor):''
  const page=await readSource(mint,'donations?status=settled&limit=100'+suffix)
  // Only prepend new records when the previous head and the change in
  // settled count agree. Late settlements require a full reconciliation.
  const prior=state.complete
  const delta=scan.target-prior?.count
  if(!scan.cursor&&delta>0&&prior?.first&&page.items[delta]?.id===prior.first&&Date.now()-prior.rebuilt<3600000){
   scan.count=prior.count
   scan.matched=prior.matched
   scan.marineToysForTots=prior.marineToysForTots
   scan.makeAWishAmerica=prior.makeAWishAmerica
   scan.rebuilt=prior.rebuilt
   accumulate({items:page.items.slice(0,delta),nextCursor:null},mint,scan)
  }else accumulate(page,mint,scan)
  if(scan.cursor)return {...state,status:'syncing'}
 }
 if(scan.count!==scan.target)throw Error('History changed')
 const status=scan.count&&!scan.matched?'unmatched':'confirmed'
 return {status,complete:{...scan,status,at:Date.now(),rebuilt:scan.rebuilt??Date.now()}}
}
function result(mint,state){
 const {marineToysForTots,makeAWishAmerica,at}=state.complete||{}
 return json({mint,status:state.status||'syncing',marineToysForTots,makeAWishAmerica,asOf:at})
}
async function transfers(db){
 const row=await db.prepare('SELECT * FROM tracker WHERE id=1').first()
 if(!row)return json({status:'prelaunch'})
 let state=JSON.parse(row.snapshot)
 if(Date.now()<row.refresh_at)return result(row.mint,state)
 const lock=await db.prepare('UPDATE tracker SET refresh_at=?, revision=revision+1 WHERE id=1 AND revision=?').bind(Date.now()+20000,row.revision).run()
 if(!lock.meta.changes)return result(row.mint,state)
 try{state=await update(row.mint,state)}
 catch(e){
  console.warn('Unable to refresh charity records',e.message)
  state={status:'paused',complete:state.complete}
 }
 const delay=state.scan?6000:30000
 const saved=await db.prepare('UPDATE tracker SET snapshot=?,refresh_at=? WHERE id=1 AND revision=?').bind(JSON.stringify(state),Date.now()+delay,row.revision+1).run()
 return saved.meta.changes?result(row.mint,state):json({status:'syncing'})
}
// Restrict the public bridge to the launchpad's read-only routes.
async function launchpad(path){
 const suffix=path==='/api/tokens'?'?limit=100':''
 try{
  const upstream=await fetch('https://wishtree-beta.vercel.app'+path+suffix,{
   headers:{Accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(9500)
  })
  if(!upstream.ok||!upstream.headers.get('content-type')?.includes('application/json'))throw Error()
  return json(await upstream.json())
 }catch{return json({error:'Launchpad unavailable'},503)}
}
export default {
 async fetch(request,env){
  const route=new URL(request.url).pathname
  const path=route==='/setup'?'/setup.html':route
  if(path==='/api/mint')return saveMint(request,env.DB,env)
  if(path==='/setup.html'&&!await owner(request,env))return new Response('Owner sign-in required',{status:403})
  if(!['HEAD','GET'].includes(request.method))return new Response(null,{status:405})
  if(path==='/api/charity-transfers')return transfers(env.DB)
  if(['/api/launch/status','/api/tokens','/api/leaderboard'].includes(path))return launchpad(path)
  if(path==='/api/impact')return impact()
  const file=assets[path==='/'?'/index.html':path]
  if(!file)return new Response('Not found',{status:404})
  const [type,data]=file
  const bytes=type.startsWith('image/')?Uint8Array.from(atob(data),c=>c.charCodeAt(0)):data
  return new Response(request.method==='HEAD'?null:bytes,{headers:{'content-type':type,'cache-control':'private, no-cache'}})
 }
}
