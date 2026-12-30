import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdir, readFile, writeFile, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {unzip} from 'fflate';
import wheels from './uv.json' with {type:'json'};

export const renderer = join(import.meta.dirname, '..', 'renderer');
const run = promisify(execFile);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function ensureUv(root:string, platform:string, signal?:AbortSignal) {
  const wheel = wheels[platform as keyof typeof wheels];
  if (!wheel || (process.platform === 'linux' && !(process.report.getReport() as {header:{glibcVersionRuntime?:string}}).header.glibcVersionRuntime))
    throw Error('DashView requires 64-bit macOS or glibc Linux on Intel/AMD or ARM.');
  const [url, digest] = wheel;
  const path = join(root, 'uv-'+digest.slice(0,12));
  if (!existsSync(path)) {
    const timeout=AbortSignal.timeout(180000);
    const res = await fetch(url, {signal:signal?AbortSignal.any([signal,timeout]):timeout});
    if (!res.ok) throw Error('Python installer download failed: HTTP '+res.status);
    const data = Buffer.from(await res.arrayBuffer());
    if (sha(data) !== digest) throw Error('Python installer checksum mismatch');
    const binary = await new Promise<Uint8Array>((resolve,reject) =>
      unzip(data, {filter: f=>f.name.endsWith('/scripts/uv')}, (err, files) =>
        err ? reject(err) : resolve(Object.values(files)[0])));
    await writeFile(path+'.tmp', binary, {mode:0o700});
    await rename(path+'.tmp', path);
  }
  return path;
}

// No global Python, pip, shell scripts, or privileged install steps.
export async function setup(root:string, log:(msg:string)=>void, signal?:AbortSignal) {
  await mkdir(root, {recursive:true, mode:0o700});
  const platform = process.platform+'-'+process.arch;
  const req = join(renderer,'requirements.txt');
  const envDir = join(root, platform+'-'+sha(await readFile(req)).slice(0,12));
  const python = join(envDir,'bin','python');
  const ready = join(envDir,'.ready');
  if (!existsSync(ready) || !existsSync(python)) {
    log('Preparing the DashView renderer. First launch needs internet access and can take several minutes.');
    const uv = await ensureUv(root,platform,signal);
    const opts = {signal,timeout:600000,cwd:root,env:{...process.env,TMPDIR:root,UV_NO_CONFIG:'1',
      UV_CACHE_DIR:join(root,'cache'),UV_PYTHON_INSTALL_DIR:join(root,'python'),
      UV_PYTHON_BIN_DIR:join(root,'bin'),UV_NO_PROGRESS:'1'}};
    await run(uv,['venv','--clear','--python','3.14',envDir],opts);
    await run(uv,['pip','sync','--python',python,'--only-binary',':all:','--strict',req],opts);
    await run(python,['-c','import pyatv, imageio_ffmpeg, emoji, PIL, pydantic'],opts);
    await writeFile(ready,'');
  }
  return python;
}
