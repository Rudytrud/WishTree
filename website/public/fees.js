const original=document.querySelector('.intro .fee-meter')
const template=original.cloneNode(true)
for(const anchor of document.querySelectorAll('#jar-copy p,#explore .tools')){
 anchor.after(template.cloneNode(true))
}
const meters=[...document.querySelectorAll('.fee-meter')]
const sol=n=>(n/1000000000n).toLocaleString('en-US')+('.'+String(n%1000000000n).padStart(9,'0')).replace(/0+$/,'').replace(/[.]$/,'')+' SOL'

// Use a shared, expanding scale so the fills stay comparable without a cap.
function render(meter,values,example=false){
 const high=values[0]>values[1]?values[0]:values[1]
 let scale=1000000000n
 while(scale<high)scale*=2n
 meter.querySelector('b').textContent=example?'Example split':'Fees sent'
 meter.querySelector('.fee-caption span').textContent='Scale 0–'+sol(scale)
 meter.querySelectorAll('.fee-row').forEach((row,index)=>{
  row.querySelector('strong').textContent=sol(values[index])
  const fill=row.querySelector('.fee-track span')
  const fraction=Number(values[index]*1000000000n/scale)/1e9
  fill.style.transform='scaleX('+fraction+')'
 })
}

window.previewFees=(container,half)=>{
 let meter=container.querySelector('.fee-meter')
 if(!meter){
  meter=template.cloneNode(true)
  meter.setAttribute('aria-label','Example fee split')
  container.replaceChildren(meter)
  meter.getBoundingClientRect()
 }else container.replaceChildren(meter)
 render(meter,[half,half],true)
}

// Only confirmed recipient totals belong here. Never use the sample coins or
// halve the treasury balance to infer a payout.
let timer,busy=false
async function refresh(){
 if(document.hidden||busy)return
 clearTimeout(timer)
 busy=true
 let interval=30000
 try{
  const res=await fetch('/api/charity-transfers',{cache:'no-store',signal:AbortSignal.timeout(15000)})
  if(!res.ok)throw Error()
  const data=await res.json()
  if(data.status==='prelaunch'){
   for(const meter of meters)if(meter.querySelector('.fee-caption span').textContent!=='Pre-launch')meter.innerHTML=template.innerHTML
   return
  }
  if(data.status==='syncing')interval=7500
  if(['syncing','waiting','paused','unmatched'].includes(data.status)){
   const label={syncing:'Syncing history',waiting:'Awaiting records',paused:'Updates paused',unmatched:'Checking recipients'}[data.status]
   for(const meter of meters){
    if(data.asOf&&data.status!=='unmatched')render(meter,[BigInt(data.marineToysForTots),BigInt(data.makeAWishAmerica)])
    else{
     meter.querySelectorAll('.fee-row strong').forEach(el=>el.textContent='—')
     meter.querySelectorAll('.fee-track span').forEach(el=>el.style.transform='scaleX(0)')
    }
    meter.querySelector('.fee-caption span').textContent=label
   }
   return
  }
  const amounts=[data.marineToysForTots,data.makeAWishAmerica]
  if(data.status!=='confirmed'||!amounts.every(n=>typeof n==='string'&&/^\d{1,30}$/.test(n)))throw Error()
  for(const meter of meters)render(meter,amounts.map(BigInt))
 }catch{
  for(const meter of meters){
   meter.querySelector('.fee-caption span').textContent='Updates paused'
   meter.querySelectorAll('.fee-row strong').forEach(el=>el.textContent='—')
   meter.querySelectorAll('.fee-track span').forEach(el=>el.style.transform='scaleX(0)')
  }
 }finally{busy=false;timer=setTimeout(refresh,interval)}
}
refresh()
document.addEventListener('visibilitychange',refresh)
