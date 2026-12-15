"""Pure source transform. Caller writes a release clone, never the live worker."""
import hashlib

SOURCE_SHA256 = '46e38f991e7ef84cf42e114a88842940292c542f4160a2b2b7b2cc8f951fd06d'

def patch_source(source):
    source = source.replace('\r\n', '\n')
    if hashlib.sha256(source.encode()).hexdigest() != SOURCE_SHA256:
        raise ValueError('Exact native worker version/hash changed')
    patches = {
        '                data = None\n':
        "                if self.path.startswith(('/motion/', '/map/')):\n                    graphics = getattr(worker, 'graphics', None)\n                    if graphics is None: return self.respond(503, {'error': 'graphics_offline'})\n                    return graphics.dispatch(self, DOWNLOAD_LIMIT, UPLOAD_LIMIT)\n                data = None\n",
        '    server = make_server(worker, args.port)\n':
        "    graphics_root = os.environ.get('VF_GRAPHICS_ROOT')\n    if graphics_root:\n        sys.path.insert(0, str(Path(graphics_root).resolve() / 'shared-graphics-worker'))\n        from graphics_bootstrap import attach_graphics\n        attach_graphics(worker, graphics_root)\n    server = make_server(worker, args.port)\n",
        '        worker.close()\n':
        "        try:\n            if getattr(worker, 'graphics', None): worker.graphics.close()\n        finally:\n            worker.close()\n",
    }
    for old, new in patches.items():
        if source.count(old) != 1: raise ValueError('Native worker anchor changed')
        source = source.replace(old, new)
    return source
