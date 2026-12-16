import json, os, re, shutil, subprocess, sys, urllib.request, zipfile
from pathlib import Path

src = Path('runtime')
work = Path('.work')
stage = work / 'stage'
bundle = Path('bundle.zip')
pkg = '@deepseek-ai/dsh'
allowed = r'0\.3\.(0|[1-9]\d{0,4})(-rc\.(0|[1-9]\d{0,4}))?'
roots = ['bootstrap.cjs','transport.cjs','mobile.patch.yml','reply-components.md','compat','node_modules']
blocked = r'\.(map|exe|dll|pdb|node|so|dylib)$'

def check(ok, message):
    if not ok:
        raise ValueError(message)

def read(path):
    return json.loads(path.read_text(encoding='utf8'))

def write(path, obj):
    path.write_text(json.dumps(obj, indent=2), encoding='utf8')

def discover():
    tags = json.load(urllib.request.urlopen('https://registry.npmjs.org/-/package/@deepseek-ai%2fdsh/dist-tags', timeout=30))
    v = tags['latest']
    check(re.fullmatch(allowed, v), 'Review compatibility before upgrading to '+v)
    tag = 'dsh-v'+v
    release = json.loads(subprocess.check_output(['gh','api','repos/deepseek-ai/deepseek-harness/releases/tags/'+tag]))
    check(release['tag_name']==tag and not release['draft'], 'Missing upstream release')
    existing = subprocess.check_output(['gh','release','list','--limit','100','--json','tagName'])
    if tag in [r['tagName'] for r in json.loads(existing)]:
        print('Already published', v)
        return
    print('Candidate', v)
    with open(os.environ['GITHUB_OUTPUT'],'a') as out:
        print('version='+v,file=out)

def build(v):
    stage.mkdir(parents=True)
    manifest = read(src/'package.json')
    pinned = manifest['dependencies'][pkg]
    manifest['dependencies'][pkg] = v
    write(src/'package.json', manifest)
    shutil.copy(src/'package.json', stage)
    shutil.copy(src/'package-lock.json', stage)
    def npm(*args):
        subprocess.run(['npm.cmd',*args,'--ignore-scripts','--no-fund','--no-audit','--registry=https://registry.npmjs.org'],cwd=stage,check=True)
    if v != pinned:
        npm('install','--package-lock-only')
    lock = read(stage/'package-lock.json')['packages']
    for name, item in lock.items():
        if name:
            check(item.get('resolved','').startswith('https://registry.npmjs.org/') and item.get('integrity','').startswith('sha512-'),name)
    dsh = lock['node_modules/'+pkg]
    dist = json.load(urllib.request.urlopen('https://registry.npmjs.org/@deepseek-ai%2fdsh/'+v,timeout=30))['dist']
    check(dsh['version']==v and dsh['integrity']==dist['integrity'], 'Registry mismatch')
    check(dsh['engines']=={'node':'^24.22.3 || >=26.13.1'} and lock['node_modules/@deepseek-ai/node-addon-system']['version']=='0.1.2','Review native compatibility')
    npm('ci','--os=openharmony','--cpu=arm64')
    for name in roots[:4]:
        shutil.copy(src/name, stage)
    shutil.copytree(src/'compat',stage/'compat')
    modules = stage/'node_modules'
    facade = modules/'ohdsh-api-facade'
    shutil.copytree(src/'vendor'/facade.name,facade)
    meta = read(facade/'package.json')
    for name in meta['peerDependencies']:
        if name.startswith(pkg+'-'):
            check(read(modules/name/'package.json')['version']==v,name)
            meta['peerDependencies'][name]=v
    write(facade/'package.json',meta)
    shutil.copy(src/'vendor/dsh-host-plugin-inventory-index.js',modules/'@deepseek-ai/dsh-host-plugin-inventory/lib/index.js')
    flock = modules/'@deepseek-ai/node-addon-system/lib/flock.js'
    code = flock.read_text(encoding='utf8')
    mark = '    const { platform, arch } = process;'
    check(code.count(mark)==1,'flock API changed')
    flock.write_text(code.replace(mark, """    // PURETALK_OHOS_FLOCK
    if (process.platform === 'openharmony') {
        const addon = { exports: {} };
        process.dlopen(addon, '/data/storage/el1/bundle/libs/arm64/libsystem.so');
        return binding = addon.exports;
    }
"""+mark),encoding='utf8',newline='\n')
    for script in ['patch-presets.cjs','patch-attachments.cjs']:
        subprocess.run(['node',src/script,stage],check=True)
    with zipfile.ZipFile(bundle,'x',zipfile.ZIP_DEFLATED) as z:
        for name in roots:
            root = stage/name
            for f in sorted(root.rglob('*')) if root.is_dir() else [root]:
                if f.is_file() and '.bin' not in f.parts and not re.search(blocked,f.name,re.I):
                    check(not f.is_symlink(),str(f))
                    z.write(f,f.relative_to(stage).as_posix())
    validate(v)
    test = work/'test'
    with zipfile.ZipFile(bundle) as z:
        z.extractall(test)
    helpers = ['@koromix/koffi-win32-x64','@img/sharp-win32-x64']
    subprocess.run(['npm.cmd','install','--prefix',work,'--ignore-scripts','--no-save','--no-audit','--no-fund',
                    *[n+'@'+lock['node_modules/'+n]['version'] for n in helpers]],check=True)
    subprocess.run(['node',src/'check-host.cjs',test],check=True)

def validate(v):
    check(bundle.stat().st_size<=300*1024**2,'Oversized ZIP')
    with zipfile.ZipFile(bundle) as z:
        check(len(z.infolist())<=100000 and sum(i.file_size for i in z.infolist())<=1500*1024**2,'Expansion limit')
        names=set()
        for i in z.infolist():
            n=i.filename
            parts=n.split('/')
            check(n==i.orig_filename and n not in names and not set(parts)&{'','.','..','.bin'} and
                  (n in roots[:4] or parts[0] in roots[4:]) and ':' not in n and '\\' not in n and
                  not re.search(blocked,n,re.I) and (i.external_attr>>28) in (0,8),n)
            names.add(n)
        check(set(roots[:4]+['node_modules/ohdsh-api-facade/lib/index.js','compat/jitless-env.cjs'])<=names,'Missing adapter')
        check(json.loads(z.read('node_modules/'+pkg+'/package.json'))['version']==v,'Wrong DSH version')
        check(z.testzip() is None,'Corrupt ZIP')

if __name__ == '__main__':
    if sys.argv[1]=='discover':
        discover()
    else:
        version=os.environ['VERSION']
        check(re.fullmatch(allowed,version),'Invalid version')
        {'build':build,'validate':validate}[sys.argv[1]](version)
