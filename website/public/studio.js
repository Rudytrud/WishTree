import * as T from './vendor/three.module.js'
const V=(...v)=>new T.Vector3(...v), pi=Math.PI, tau=2*pi
const add=(p,o,x=0,y=0,z=0)=>{p.add(o);o.position.set(x,y,z);return o}
const group=(p,...v)=>add(p,new T.Group(),...v)
const mesh=(p,g,m,...v)=>add(p,new T.Mesh(g,m),...v)
const box=(p,m,x,y,z,...v)=>mesh(p,new T.BoxGeometry(x,y,z),m,...v)
const ring=(p,m,r,d,y)=>{let a=mesh(p,new T.TorusGeometry(r,d,12,112),m,0,y,0);a.rotation.x=pi/2;return a}
const phong=(color,props={})=>new T.MeshPhongMaterial({color,...props})
const curve=pts=>new T.CatmullRomCurve3(pts.map(a=>V(...a)))
const mix=(a,b,k)=>a+(b-a)*k
const smooth=(a,b,t)=>{let x=Math.max(0,Math.min(1,(t-a)/(b-a)));return x*x*(3-2*x)}
let seed=4025745462
const random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
function texture(w,h,fn){
 const c=document.createElement('canvas');c.width=w;c.height=h
 fn(c.getContext('2d'),w,h)
 const t=new T.CanvasTexture(c);t.wrapS=t.wrapT=T.RepeatWrapping;t.anisotropy=4;return t
}
function coinModel(scene,map){
 const coin=group(scene)
 const face=phong(0xffc358,{map,bumpMap:map,bumpScale:.012,shininess:24,specular:0xffda87})
 const metal=phong(0xe7a335,{specular:0xffe7a6,shininess:14})
 for(const side of [-1,1]){
  const disk=mesh(coin,new T.CircleGeometry(.54,112),face,0,0,.036*side)
  disk.rotation.y=side<0?pi:0
  mesh(coin,new T.TorusGeometry(.535,.006,8,112),metal,0,0,.036*side)
 }
 const geo=new T.CylinderGeometry(.54,.54,.072,330,1,true)
 const pos=geo.attributes.position
 for(let i=0;i<pos.count;i++)if(i%331%2){pos.setX(i,pos.getX(i)*.986);pos.setZ(i,pos.getZ(i)*.986)}
 geo.computeVertexNormals()
 mesh(coin,geo,phong(0xd9952d,{specular:0xffe09b,shininess:11,flatShading:true})).rotation.x=pi/2
 return coin
}
// Softboxes reflected in clear glass, evaluated from the moving eye.
function crystal(power,side){
 return new T.ShaderMaterial({transparent:true,depthWrite:false,side,
 uniforms:{power:{value:power}},
 vertexShader:`varying vec3 N,P;
 void main(){N=mat3(modelMatrix)*normal;P=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(P,1.);}`,
 fragmentShader:`varying vec3 N,P;uniform float power;
 float strip(vec3 r,vec3 axis,float width,float height){
  vec3 s=normalize(axis);
  float u=dot(r,normalize(cross(s,vec3(0.,1.,0.))));
  return smoothstep(.4,.9,dot(r,s))*(1.-smoothstep(width*.28,width,abs(u)))*(1.-smoothstep(height*.5,height,abs(r.y-s.y)));
 }
 void main(){
  vec3 n=normalize(N),v=normalize(cameraPosition-P),r=reflect(-v,n);
  float f=pow(1.-abs(dot(n,v)),3.);
  float a=strip(r,vec3(-.9,.22,-.46),.085,.8)+strip(r,vec3(-.96,.22,-.29),.028,.74)
    +strip(r,vec3(.76,.1,-.7),.13,.86)+.45*strip(r,vec3(-.65,.45,.8),.31,.34)
    +.34*strip(r,vec3(.56,.0,.86),.028,.82)+.42*strip(r,vec3(.85,.34,.3),.34,.69);
  a+=smoothstep(.91,.99,abs(r.y))*.57;
  float shine=clamp(a+f*.83,0.,1.);
  gl_FragColor=vec4(mix(vec3(.35,.67,.62),vec3(1.,.99,.95),sqrt(shine)),min(.99,(shine+.016)*power));
  #include <colorspace_fragment>
 }`})
}
function satin(mat,parent,points,width,loop=false){
 const line=curve(points),n=52,m=12,g=new T.PlaneGeometry(1,1,m,n),pos=g.attributes.position
 for(let i=0;i<=n;i++){
  let t=i/n,c=line.getPoint(t),v=line.getTangent(t)
  let across=loop?V(0,0,1):V(1,0,0)
  across.addScaledVector(v,-v.dot(across)).normalize().applyAxisAngle(v,loop?.48*Math.sin(t*tau+.6):.16*Math.sin(6*t))
  let normal=v.clone().cross(across)
  for(let j=0;j<=m;j++){
   let u=j/m-.5,d=c.clone().addScaledVector(across,u*width*(loop?.62+.48*Math.sin(pi*t):1))
   d.addScaledVector(normal,width*(.13*Math.cos(pi*u)+.024*Math.cos(4*pi*u+5*t)))
   pos.setXYZ(i*(m+1)+j,d.x,d.y,d.z)
  }
 }
 g.computeVertexNormals();return mesh(parent,g,mat)
}
function bow(parent,x,y,z,scale,mat){
 const p=group(parent,x,y,z);p.scale.setScalar(scale)
 for(const s of [-1,1]){
  const l=group(p);l.rotation.y=s*.21;l.rotation.z=s*(s>0?.04:.14)
  satin(mat,l,[[0,0,0],[s*.42,.37,0],[s*.93,.56,0],[s*1.13,.29,0],[s*.86,.045,.03],[s*.45,.08,.04],[0,0,.02]],.51,true)
 }
 let knot=mesh(p,new T.SphereGeometry(.24,32,24),mat,0,.06,.06)
 knot.scale.set(.77,.91,1.26)
 return p
}
function makeJar(scene,map,ribbon){
 const jar=group(scene)
 const profile=[[.002,-3.56],[1.55,-3.56],[1.7,-3.52],[1.79,-3.39],[1.8,-3.27],[1.8,-.91],[1.79,-.79],[1.74,-.68],[1.55,-.49],[1.49,-.38],[1.49,-.105],[1.535,-.07],[1.55,0],[1.52,.06],[1.45,.068],[1.415,.03],[1.41,-.36],[1.45,-.49],[1.7,-.78],[1.72,-.9],[1.72,-3.2],[1.62,-3.4],[.001,-3.4]]
 const g=new T.LatheGeometry(profile.map(([x,y])=>new T.Vector2(x,y)),128)
 mesh(jar,g,crystal(.31,T.BackSide)).renderOrder=2
 mesh(jar,g,crystal(.78,T.FrontSide)).renderOrder=3
 const lip=crystal(.94,T.DoubleSide)
 for(const [y,r,d] of [[0,1.49,.068],[-.1,1.51,.023],[-.16,1.51,.018],[-3.44,1.713,.067],[-3.51,1.63,.034]])ring(jar,lip,r,d,y).renderOrder=4
 mesh(jar,new T.CylinderGeometry(1.51,1.519,.185,112,1,true),ribbon,0,-.291)
 for(const y of [-.195,-.388])ring(jar,ribbon,1.519,.012,y)
 const tie=group(jar);tie.rotation.y=.62
 const knot=bow(tie,0,-.31,1.66,.62,ribbon)
 knot.rotation.x=.72
 for(const s of [-1,1])satin(ribbon,tie,[[0,-.28,1.57],[s*.22,-.48,1.68],[s*.37,-.69,1.91],[s*.48,-1.22,1.94],[s*.57,s===1?-1.42:-1.69,1.89]],.185)
 const pileMat=phong(0x93938e,{map,shininess:19,specular:0x949798})
 const edge=phong(0x9f9890,{specular:0xfdfaf1,shininess:15})
 const geom=new T.CylinderGeometry(.49,.49,.072,48)
 const pieces=new T.InstancedMesh(geom,[edge,pileMat,pileMat],120)
 jar.add(pieces)
 let n=0
 for(let j=0;j<6;j++)for(let l=0;l<=2;l++){
  let count=[1,6,11][l]
  for(let i=0;i<count;i++){
   let a=(i+j*.16)*tau/count,r=l*.656
   const dummy=new T.Object3D()
   dummy.position.set(r*Math.cos(a),-3.35+j*.086+random()*.046,r*Math.sin(a))
   dummy.rotation.set((random()-.5)*.36,random()*6,(random()-.5)*.39)
   dummy.scale.setScalar(.755+random()*.09);dummy.updateMatrix();pieces.setMatrixAt(n++,dummy.matrix)
  }
 }
 pieces.count=n
}
function giftBox(scene,ribbon){
 seed=3066220866 // Keep the original paper grain independent of scene geometry.
 const present=group(scene,7.65,-3.56,-1.65)
 present.rotation.y=-.31
 const paper=texture(512,512,(c,w,h)=>{
  c.fillStyle='#ad0c24';c.fillRect(0,0,w,h)
  for(let i=0;i<46000;i++){c.fillStyle=random()>.5?'#ffddd719':'#0004';c.fillRect(random()*w,random()*h,1,1)}
 })
 paper.colorSpace=T.SRGBColorSpace
 const red=phong(0xffffff,{map:paper,bumpMap:paper,bumpScale:.003,specular:0x3e1616,shininess:20})
 box(present,red,3.06,2.25,2.66,0,1.125,0)
 box(present,phong(0x510414),3.078,.046,2.68,0,2.24,0)
 box(present,red,3.13,.37,2.74,0,2.439,0)
 for(const side of [-1,1]){
  box(present,ribbon,.43,2.631,.022,0,1.316,1.38*side)
  box(present,ribbon,.022,2.631,.43,1.574*side,1.316,0)
 }
 box(present,ribbon,.43,.023,2.78,0,2.637,0);box(present,ribbon,3.17,.02,.43,0,2.655,0)
 const top=bow(present,0,2.74,0,1.18,ribbon)
 top.rotation.y=.23
 for(let s of [-1,1])satin(ribbon,present,[[0,2.78,0],[.45*s,2.89,.47],[.83*s,2.734,1.25],[.91*s,2.55,1.51],[1.09*s,2.03,1.51],[1.13*s,s>0?1.87:1.56,1.65]],.39)
}
export async function start(film){
 const renderer=new T.WebGLRenderer({antialias:true,alpha:true,powerPreference:'high-performance'})
 const scene=new T.Scene(),camera=new T.PerspectiveCamera(32,1,.04,60)
 const map=await new T.TextureLoader().loadAsync('coin.webp')
 map.colorSpace=T.SRGBColorSpace;map.anisotropy=4
 const coin=coinModel(scene,map)
 const ribbon=phong(0x790015,{side:T.DoubleSide,specular:0xca7c83,shininess:32})
 makeJar(scene,map,ribbon)
 const giftRig=group(scene);giftBox(giftRig,ribbon)
 scene.traverse(o=>{if(o.isMesh&&!o.material.transparent){o.castShadow=true;o.receiveShadow=true}})
 renderer.shadowMap.enabled=true;renderer.shadowMap.type=T.PCFShadowMap
 scene.add(new T.HemisphereLight(0xfffaf5,0x829fa0,1.04))
 for(const [x,y,z,k,c] of [[-5,6,4,2.12,0xfff4ed],[4,2,3,.85,0xcaf9ff],[2,5,-5,2.6,0xffe8dc],[-5,1,-3,1.4,0xaaedff]]){
  const light=add(scene,new T.DirectionalLight(c,k),x,y,z)
  if(y===6){light.castShadow=true;light.position.set(-5,10,8);light.shadow.mapSize.set(1024,1024);light.shadow.normalBias=.012;light.shadow.bias=-.0003;light.shadow.radius=3;Object.assign(light.shadow.camera,{left:-5,right:9,top:6,bottom:-8,near:.2,far:30});light.shadow.camera.updateProjectionMatrix()}
 }
 const shadow=texture(128,128,c=>{let g=c.createRadialGradient(64,64,0,64,64,64);g.addColorStop(0,'black');g.addColorStop(.63,'#0009');g.addColorStop(1,'#0000');c.fillStyle=g;c.fillRect(0,0,128,128)})
 for(let [x,z] of [[0,0],[7.65,-1.65]]){
  const a=mesh(x?giftRig:scene,new T.PlaneGeometry(6.2,5.3),new T.MeshBasicMaterial({transparent:true,map:shadow,depthWrite:false}),x,-3.58,z)
  a.rotation.x=-pi/2
 }
 const canvas=renderer.domElement
 canvas.id='cinema';canvas.ariaHidden='true'
 let width=0,height=0
 function draw(t,w,h,mobile,tilt,idle){
  if(width!==w||height!==h){
   width=w;height=h
   renderer.setPixelRatio(Math.min(devicePixelRatio,1.75,Math.sqrt(2350000/(w*h))))
   renderer.setSize(w,h,false);camera.aspect=w/h
  }
  const s=(a,b)=>smooth(a,b,t)
  const zoom=s(.08,.96),jar=s(1.11,1.98),gift=s(2.12,3.0)
  const path=(a,b,c,d)=>a+(b-a)*zoom+(c-b)*jar+(d-c)*gift
  const progress=Math.min(1,t/1.91)
  const bounce=.18*Math.sin(pi*s(1.91,2.035))+.037*Math.sin(pi*s(2.035,2.12))
  const drop=progress**2
  coin.position.set(.49*drop,2.12-4.89*drop+bounce,.32*drop)
  const spin=idle+2*pi*(.38*progress*1.91+.62*s(.035,1.04))+pi*(2.5-.76*.91)*s(1.08,1.91)
  coin.rotation.set(-spin+.13*Math.sin(4*t)*(1-jar)+bounce,.29*Math.sin(4.43*t)*(1-jar),-.085+.3*Math.sin(3*t))
  giftRig.position.set(-3.69*gift,0,1.05*gift)
  const look=coin.position.clone().lerp(V(0,-1.67,0),s(1.53,2.04)).lerp(V(1.98,-1.78,-.3),gift)
  const above=s(1.06,1.46)*(1-s(1.59,1.97))
  const yaw=path(-.235,.36,-.16,.11)+tilt*.11+.34*above-.21*Math.sin(pi*gift)
  const pitch=path(.135,.21,.174,.29)+above*.99+.09*Math.sin(pi*gift)
  const span=mobile?path(Math.max(6.65,3.3*h/w),Math.max(2.94,1.32*h/w),Math.max(9.65,4.45*h/w),Math.max(10,8.95*h/w)):path(4.35,Math.max(1.68,2.38*h/w),Math.max(5.27,7.7*h/w),Math.max(7.5,15.75*h/w))
  const dist=span/(2*Math.tan(camera.fov*pi/360))
  camera.position.copy(look).addScaledVector(V(Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),Math.cos(yaw)*Math.cos(pitch)),dist)
  camera.lookAt(look)
  camera.rotateZ(.055*Math.sin(2*pi*zoom)-.09*above+.045*Math.sin(gift*tau))
  const x=mobile?mix(.55,.5,zoom):path(.651,.286,.704,.283)
  const y=mobile?path(.374,.326,.317,.323):path(.443,.506,.506,.511)
  camera.updateProjectionMatrix()
  camera.projectionMatrix.elements[8]=1-x*2;camera.projectionMatrix.elements[9]=y*2-1
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
  renderer.shadowMap.needsUpdate=t<3||!renderer.shadowMap.baked;renderer.shadowMap.baked=t>=3;renderer.shadowMap.autoUpdate=false
  renderer.render(scene,camera)
 }
 film.insertBefore(canvas,film.querySelector('#shade'))
 canvas.addEventListener('webglcontextlost',()=>{canvas.lost=true;film.classList.remove('spatial');window.dispatchEvent(new Event('resize'))})
 return draw
}
