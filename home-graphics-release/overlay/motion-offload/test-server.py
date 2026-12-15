import os, sys, json, hmac
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from transport import MotionService, dispatch_motion, MAX_BODY
service = MotionService([sys.argv[1], sys.argv[2], sys.argv[3]], os.environ.get('MOTION_TEST_CONTRACT','transport-test'), lambda: lambda: None)
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def respond(self, status, data):
        body=json.dumps(data).encode(); self.send_response(status); self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def dispatch(self):
        if not hmac.compare_digest(self.headers.get('Authorization',''),'Bearer '+os.environ['MOTION_TEST_TOKEN']): return self.respond(401,{})
        try:
            length=int(self.headers.get('Content-Length','0'))
            if length>MAX_BODY: return self.respond(413,{})
            data=json.loads(self.rfile.read(length)) if length else None
            if not dispatch_motion(self,service,data): self.respond(404,{})
        except (ValueError,KeyError,TypeError): self.respond(400,{})
        except RuntimeError as error: self.respond(503,{'error':str(error)})
    do_GET=do_POST=do_DELETE=dispatch
server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
print(server.server_port,flush=True)
try: server.serve_forever()
finally: server.server_close()
