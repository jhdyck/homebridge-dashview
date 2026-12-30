// Local preflight only. This does not contact or submit to Homebridge.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import semver from 'semver';

const read=path=>JSON.parse(readFileSync(path,'utf8'));
const pkg=read('package.json');
const config=read('config.schema.json');
const lock=read('package-lock.json');
assert.equal(pkg.name,'homebridge-dashview');
assert.equal(pkg.version,lock.version);
assert(semver.valid(pkg.version) && !semver.prerelease(pkg.version));
assert.equal(pkg.license,'MIT');
for(const keyword of ['homebridge-plugin','supports-hap','camera'])
  assert(pkg.keywords.includes(keyword),keyword);
for(const url of [pkg.homepage,pkg.bugs.url,pkg.repository.url.replace(/^git\+/,'')])
  assert(url.startsWith('https://github.com/jhdyck/homebridge-dashview'));
for(const kind of ['preinstall','install','postinstall']) assert(!(kind in pkg.scripts));
for(const [name,range] of Object.entries({...pkg.dependencies,...pkg.optionalDependencies})){
  assert(!['homebridge','hap-nodejs','@homebridge/hap-nodejs'].includes(name),name);
  assert(semver.validRange(range),name);
}
for(const version of ['22.20.0','24.0.0','26.0.0',process.versions.node])
  assert(semver.satisfies(version,pkg.engines.node),version);
assert(semver.satisfies(lock.packages['node_modules/homebridge'].version,pkg.engines.homebridge));
assert.equal(config.pluginAlias,'DashView');
assert.equal(config.pluginType,'platform');
assert.equal(config.schema.type,'object');
assert.equal(config.schema.properties.name.type,'string');
function checkRequired(node) {
  if(!node || typeof node!=='object') return;
  if(Object.hasOwn(node,'required')) assert(Array.isArray(node.required));
  Object.values(node).forEach(checkRequired);
}
checkRequired(config.schema);
const html=readFileSync('homebridge-ui/public/index.html','utf8');
for(const [field,options] of Object.entries(config.schema.properties)){
  if(field!=='name') assert(html.includes('id="'+field+'"'),field);
  if(options.type==='boolean') assert.equal(typeof options.default,'boolean');
}
assert.equal(config.schema.properties.diagnostics.default,false);
const packed=JSON.parse(execFileSync(process.execPath,[process.env.npm_execpath,
  'pack','--dry-run','--json','--ignore-scripts'],{encoding:'utf8'}));
// npm 11 returned an array. npm 12 keys the result by package name.
const pack=Array.isArray(packed) ? packed[0] : packed[pkg.name];
assert.equal(pack.id,pkg.name+'@'+pkg.version);
const paths=new Set(pack.files.map(file=>file.path));
for(const path of [pkg.main,'README.md','LICENSE','config.schema.json','homebridge-ui/server.js',
  'homebridge-ui/public/settings.js','renderer/requirements.txt','renderer/worker.py','renderer/video.py',
  'renderer/Inter-OFL.txt','renderer/Noto-OFL.txt','dist/uv.json']) assert(paths.has(path),path);
for(const path of paths){
  assert(/^(?:LICENSE|README\.md|(?:package|config\.schema)\.json|dist\/[\w-]+\.(?:js|json)|homebridge-ui\/(?:public\/)?[\w-]+\.(?:js|html|css)|renderer\/[\w-]+\.(?:py|txt|ttf))$/.test(path),path);
}
console.log(`Package preflight passed for ${pkg.name} ${pkg.version} (${paths.size} files). See docs/release-checks.md for manual checks.`);
