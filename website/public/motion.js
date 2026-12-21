const $=s=>document.querySelector(s),film=$('#film'),token=$('#token'),backup=$('#backup'),snow=$('#snow'),ctx=snow.getContext('2d')
const texts=[...document.querySelectorAll('.sceneText')],reduced=matchMedia('(prefers-reduced-motion:reduce)')
const clamp=x=>Math.max(0,Math.min(1,x)),smooth=x=>clamp(x)**2*(3-2*clamp(x)),mix=(a,b,p)=>a+(b-a)*p
let w,h,mobile,travel,scroll=0,aim=0,last=0,tilt=0,mouse=0,dirty=true
const jump=i=>i>3?$('#explore').scrollIntoView():window.scrollTo(0,travel*i/3.24)
const shots=['The drop','The trade','The jar','The gift'].map((label,i)=>{
 const b=document.createElement('button')
 b.textContent='0'+i;b.ariaLabel=label;b.onclick=()=>jump(i)
 $('#shots').append(b);return b
})
$('#next').onclick=()=>jump(Math.min(4,Math.floor(aim+.45)+1))
function measure(){
 w=film.clientWidth;h=film.clientHeight;mobile=w<=h||w<=680
 travel=$('#journey').offsetHeight-h
 snow.width=w;snow.height=h
 dirty=true;read()
}
function read(){
 aim=3.24*clamp(scrollY/travel)
 document.body.classList.toggle('market',scrollY>travel+h*.72)
}
addEventListener('scroll',read,{passive:true})
addEventListener('resize',measure)
addEventListener('pointermove',e=>{if(e.pointerType==='mouse')mouse=e.clientX/w-.5})
measure();scroll=aim
if(window.ResizeObserver)new ResizeObserver(measure).observe(film)
let draw=(a,b,c)=>backup.style.transform='perspective(1800px) rotateX('+a+'rad) rotateY('+b+'rad) rotateZ('+c+'rad)'
let cinematic
import("./studio.js").then(m=>m.start(film)).then(render=>{cinematic=render;dirty=true}).catch(console.warn)
function place(el,x,y,size,opacity=1){
 el.style.transform='translate3d('+(x-size/2)+'px,'+(y-size/2)+'px,0) scale('+size/600+')'
 el.style.opacity=opacity
}
let phase=0
function frame(t){
 const p=reduced.matches?Math.min(3,Math.round(t)):t
 const step=(a,b)=>smooth((p-a)/(b-a))
 const idle=reduced.matches?0:(phase>Math.PI?phase-2*Math.PI:phase)*(1-step(0,.88))
 const zoom=step(.08,.95),fall=step(1.08,2),finish=step(2.16,2.93)
 const path=(a,b,c,d)=>a+(b-a)*zoom+(c-b)*fall+(d-c)*finish
 const unit=Math.min(h,w*.8), startX=mobile?w*.55:w*.643,startY=h*(mobile?.378:.442)
 const size=mobile?Math.min(w*.33,h*.17):unit*.259
 if(!cinematic||$("#cinema").lost){
 const jarSize=mobile?Math.min(w*.87,h*.423):Math.min(w*.49,h*.78)
 const jarX=mobile?w*.5:w*.699
 const jarY=mix(h*(mobile?.55:.74)+jarSize*.34+zoom*h*.423,h*(mobile?.316:.515),step(1.05,1.86))
 const pair=mobile?Math.min(w*.49,h*.36):Math.min(w*.266,h*.6)
 const center=mobile?w*.5:w*.283
 const left=mix(jarX,center-pair*.45,finish)
 const level=mix(jarY,h*(mobile?.323:.511),finish)
 const jarWidth=mix(jarSize,pair,finish)
 place($('#glass'),left,level,jarWidth)
 const x=path(startX,mobile?w*.5:w*.29,jarX+jarSize*.135,center-pair*.315)
 const y=path(startY,h*(mobile?.34:.51),jarY+jarSize*.142,h*(mobile?.323:.511)+pair*.142)+Math.sin(zoom*Math.PI)*h*.115-Math.sin(fall*Math.PI)*h*.18
 const diameter=path(size,mobile?Math.min(w*.84,h*.385):Math.min(w*.485,h*.71),jarSize*.163,pair*.163)
 const enter=step(1.69,1.86)
 place(token,x,y,diameter,(1-enter*.32))
 const flip=reduced.matches?0:Math.PI*2*(step(0,.91)+step(1.03,1.92))
 draw(idle+flip+path(-.12,.23,1.1,.1),path(-.32,.38,-.22,.3)+tilt*.32+.44*Math.sin(flip*.5),path(-.16,.12,-.42,.25))
 place($('#present'),center+pair*(.54+.4*(1-finish)),level,pair*1.13,step(2.15,2.76))
 }
 const pan=path(0,.04,-.015,-.05)
 $("#light").style.opacity=mobile?.86:path(.86,.54,.82,.54)
 $("#light").style.transform="translate3d("+(pan*w)+"px,"+((.035-.022*p)*h)+"px,0) scale("+(1+zoom*.055-fall*.04)+")"
 if(cinematic&&!$("#cinema").lost){cinematic(p,w,h,mobile,tilt,idle);film.classList.add("spatial")}
 const title=$('h1'),shrink=step(0,.42)
 title.style.transform='translateY('+(-shrink*h*.104)+'px) scale('+(1-shrink*.8)+')'
 title.style.opacity=1-shrink
 $('.brand').style.opacity=shrink
 $('.brand').style.pointerEvents=shrink>.4?'auto':'none'
 texts.forEach((el,i)=>{
  const d=p-i,opacity=(i===3&&d>0)?1:1-smooth((Math.abs(d)-.17)/.31)
  el.inert=opacity<.45
  el.style.opacity=opacity
  el.style.translate='0 '+(-Math.max(-1,Math.min(1,d))*h*.23)+'px'
  shots[i].setAttribute('aria-current',String(i===Math.round(p)))
 })
 $('#next b').textContent=p>2.58?'Explore coins':'Follow the coin'
}
const flakes=Array.from({length:115},()=>[Math.random(),Math.random(),Math.random()**3])
function dust(time){
 ctx.clearRect(0,0,w,h)
 for(const [a,b,z] of flakes){
  const x=a*w+Math.sin(time*.00036+b*34)*21
  const y=((b+time*.000021*(1+z)-scroll*(.25+z))%1+1)%1*h
  ctx.fillStyle='rgba(225,245,247,'+(.18+b*.42-z*.23)+')'
  ctx.beginPath();ctx.arc(x,y,.55+z*1.75,0,Math.PI*2);ctx.fill()
 }
}
let prev=0
function tick(time){
 requestAnimationFrame(tick)
 const dt=Math.min(80,time-prev);prev=time
 if(scrollY>travel+h&&scroll===aim)return
 const k=reduced.matches?1:1-Math.exp(-dt/85)
 const target=reduced.matches?0:mouse
 const spinning=!reduced.matches&&aim===0&&scroll<.001&&!document.hidden&&!document.querySelector("dialog[open]")
 if(spinning){phase=(phase+dt*Math.PI/5000)%(Math.PI*2)}
 if(spinning||dirty||scroll!==aim||Math.abs(target-tilt)>.001){
  scroll=mix(scroll,aim,k);if(Math.abs(aim-scroll)<.0001)scroll=aim
  tilt=mix(tilt,target,k)
  frame(scroll)
 }
 if(dirty||(!reduced.matches&&time-last>32)){dust(time);last=time}
 dirty=false
}
requestAnimationFrame(tick)
