"""python3 tests/test_bundle_switches.py  (bundle-switches-install.py, 2026-12-03)
Snippets are the stock 2026.11.27.14 text around each anchor; results equal the live container's disk patches."""
import runpy
import unittest
from pathlib import Path

M = runpy.run_path(str(Path(__file__).resolve().parent.parent / 'bundle-switches-install.py'))

FAIL = ('x;db.prepare(`UPDATE jobs SET status = \'failed\'\n       WHERE id = @id`).run({id:e,error:t,completed_at:n,updated_at:n}),'
        'r&&RRe(!0),Nur(e),oBt({jobId:e,ok:!1,error:t});')
CJK = ('async function zWn({context:e,srtSegment:t,videoBrief:r,language:n,jobId:o,adaptive:i,variant:a,avoid:s,topic:c=null}={})'
       '{let l=cXa(i),u=uXa({adaptive:l,topic:!!c}),d=1}')
FISH = ('var rFn,q7e,nMa,nFn,eEe=P(()=>{rFn="s2.1-pro-free",q7e="s2.1-pro",nMa="2026-11-30",nFn=[{id:rFn,name:"S2.1 Pro",'
        'badge:"Free",free:!0},{id:"s2.1-pro",name:"S2.1 Pro"},{id:"s2-pro",name:"S2 Pro"}]});')
STOCK = FAIL + '\n' + CJK + '\n' + FISH


class BundleSwitches(unittest.TestCase):
    def test_live_text(self):
        out = M['patch_node'](STOCK)
        self.assertIn('r&&globalThis.__vfFailPause===!0&&RRe(!0)/* vf-custom:no-fail-pause-v1 owner 02.12.2026 */,Nur(e)', out)
        self.assertIn('={}){globalThis.__vfCjkImageQueryEnglish!==!1&&/^(korean|japanese|chinese|ko|ja|zh|zh-cn|zh-tw|zh-hans|zh-hant)$/i'
                      '.test(String(n||"").trim())&&(n="English",i=!1)/* vf-custom:cjk-image-query-english-v2 owner 02.12.2026: '
                      'CJK scripts -> English image search terms */;let l=cXa(i)', out)
        self.assertIn('nFn=[{id:"s3-pro-free",name:"S3 Pro",badge:"Free"},{id:"s2.1-pro",name:"S2.1 Pro"}', out)

    def test_idempotent(self):
        once = M['patch_node'](STOCK)
        self.assertEqual(M['patch_node'](once), once)

    def test_anchor_drift_stops(self):
        for broken in (STOCK.replace('r&&RRe(!0)', 'r&&RRe(!1)'), STOCK.replace('topic:c=null', 'topic:c'),
                       STOCK.replace('badge:"Free",free:!0', 'badge:"Free"')):
            with self.assertRaises(RuntimeError):
                M['patch_node'](broken)
        with self.assertRaises(RuntimeError):
            M['patch_node'](STOCK + '\n' + FISH)  # two Fish lists = ambiguous


if __name__ == '__main__':
    unittest.main()
