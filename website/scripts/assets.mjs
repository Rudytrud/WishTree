import fs from 'node:fs'
const assets={}
for(const name of ['index.html','setup.html','fees.js','motion.js','motion.css','studio.js','vendor/three.module.js','vendor/three.core.js','vendor/LICENSE','winter.webp','coin.webp','jar.webp','gift.webp','avatars.webp','logo.png']){
 const type=({js:'text/javascript',css:'text/css',html:'text/html',webp:'image/webp',png:'image/png'})[name.split('.').pop()]||'text/plain'
 const binary=type.startsWith('image/')
 assets['/'+name]=[type+(binary?'':'; charset=utf-8'),fs.readFileSync('public/'+name,binary?'base64':'utf8')]
}
fs.appendFileSync('dist/server/index.js','\nconst assets='+JSON.stringify(assets)+'\n')
