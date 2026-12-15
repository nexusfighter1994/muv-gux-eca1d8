import hashlib
from pathlib import Path

def once(src, old, new):
    if src.count(old) != 1:
        raise ValueError('fingerprint: '+old[:46])
    return src.replace(old,new,1)

def worker(src):
    src=once(src,"        self.busy = {'cpu': 0, 'gpu': 0}", """        self.busy = {'cpu': 0, 'gpu': 0}
        self.black_busy = self.black_done = self.black_failed = 0""")
    src=once(src,'                        utilityTrimVersion=1,','''                        utilityTrimVersion=1,
                        blackLeadVersion=1, blackLeadBusy=self.black_busy,
                        blackLeadDone=self.black_done, blackLeadFailed=self.black_failed,''')
    anchor="                if self.path == '/blobs/check' and self.command == 'POST':"
    return once(src,anchor,"""                if self.path == '/black-lead' and self.command == 'POST':
                    from pc_black_lead import analyze
                    return self.respond(200, analyze(worker, data))
"""+anchor)

def agent(raw,addon):
    if hashlib.sha256(raw).hexdigest() not in (
            '49ff552d3b89f8b5d70eb65541e3fe05d59ee21cac2519bd76690a378a97020d',
            'c59baac1f9140d41fdaa0c43d97b50ef8220b0f8fc7d965a7d8cda5aad16ccc7'):
        raise ValueError('unknown agent')
    src=once(raw.decode(),'export function createAgent(',addon+'\nexport function createAgent(')
    src=once(src,'  async function health() {',"""  const black = blackService(filePath, () => queue.length > 0 || running >= concurrency);
  async function health() {""")
    src=once(src,'      renderers: loaded,','      renderers: loaded,\n      blackLead: {...black.stats},')
    anchor="    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, await health());"
    return once(src,anchor,anchor+"""
    if (req.method === 'POST' && url.pathname === '/v1/black-lead') {
      return json(res, 200, await black.check(await readJson(req)));
    }
    if (req.method === 'POST' && url.pathname === '/v1/slow-fit') {
      const out = await black.check(await readJson(req),true);
      if (out.state!=='done') return json(res,out.state==='busy'?409:422,{state:out.state});
      res.writeHead(200,{'content-type':'video/mp4','content-length':out.data.length,'x-vf-sha256':out.digest});
      return res.end(out.data);
    }""").encode()

def queue(src):
    anchor='  return api;\n}\n\n// Recoveries'
    src=once(src,anchor,"""  Object.defineProperty(api,'blackAdmission',{value:{scopes,capacity,getState,memoryGate,claim}});
"""+anchor)
    return once(src,"stats.active-(stats.kinds['video-normalize']||0)","stats.active-(stats.kinds['video-normalize']||0)-(stats.kinds['black-lead']||0)")

def build(src):
    return once(src,"'pc_node_normalize_cli.py',","'pc_black_cli.py', 'pc_node_normalize_cli.py',")

def installer(src):
    i=src.index('def patch_20261208_node(')
    j=src.index('def patch_current_node(',i)
    function=src[i:j]
    addition="""
    # vf-custom: fixed 2026.12.08 black analysis only. Unknown native contract stays native.
    if text.count('c=await s(()=>(a.detectBlackLead||Fyo)(e))') == 1:
        from pathlib import Path
        hook += '\\n' + (Path(__file__).parent / 'node' / 'black-install.js').read_text(encoding='utf-8')
"""
    return src[:i]+once(function,"    return text + ",addition+"    return text + ")+src[j:]
