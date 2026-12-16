"""Keep anonymous clients off the shared GitHub REST quota."""
import base64, json, os, re, subprocess

repo = 'repos/' + os.environ['GITHUB_REPOSITORY']
def api(endpoint):
    return json.loads(subprocess.check_output(['gh','api',repo+endpoint]))

index = []
for release in api('/releases?per_page=100'):
    tag = release['tag_name']
    if release['draft'] or not re.fullmatch(r'dsh-v0\.3\.\d+(-rc\.\d+)?',tag):
        continue
    name = 'PureTalk-'+tag[5:]+'.ptk'
    assets = [{k:a[k] for k in ['name','size','browser_download_url']}
              for a in release['assets'] if a['state']=='uploaded' and a['name']==name]
    if assets:
        index.append(dict(tag_name=tag,draft=False,prerelease=release['prerelease'],assets=assets))
if not index:
    raise RuntimeError('No published kernels')
content = base64.b64encode((json.dumps(index,indent=2)+'\n').encode()).decode()
endpoint = '/contents/releases.json'
payload = dict(message='Refresh public kernel index', content=content, branch='main')
if any(item['name']=='releases.json' for item in api('/contents?ref=main')):
    previous = api(endpoint+'?ref=main')
    if ''.join(previous['content'].split())==content:
        print('Index already current')
        exit(0)
    payload['sha']=previous['sha']
subprocess.run(['gh','api','-X','PUT',repo+endpoint,'--input','-','--silent'],
               input=json.dumps(payload),text=True,check=True)
