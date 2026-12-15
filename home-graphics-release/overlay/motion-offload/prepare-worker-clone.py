"""Guarded clone only; does not install, launch or overwrite the canonical worker."""
import argparse, pathlib
from adapter import patch_worker

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('source',type=pathlib.Path)
    parser.add_argument('destination',type=pathlib.Path)
    args=parser.parse_args()
    destination=args.destination.resolve()
    if destination==args.source.resolve() or destination.parent!=pathlib.Path(__file__).resolve().parent:
        raise ValueError('destination must be a new clone in this overlay directory')
    patched=patch_worker(args.source.read_bytes().decode())
    compile(patched,str(destination),'exec')
    with destination.open('x',encoding='utf-8',newline='\n') as output:output.write(patched)
    print('Prepared clone; activation remains disabled without VF_MOTION_RUNTIME_JSON')
